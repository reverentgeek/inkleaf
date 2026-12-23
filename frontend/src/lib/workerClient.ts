// Request/response wrappers for the format and link-scan workers. Vite
// bundles each worker as a same-origin script, which the desktop CSP
// (`script-src 'self'`) allows. If a worker cannot load, the console says so,
// short texts are scanned inline and everything else is refused with
// WorkerUnavailable, because inline work blocks the page and cannot be timed
// out. A later job tries the worker again.
import type { FormatResult } from "./formatMarkdown";
import type { LinkScanResult } from "./linkScan";

/**
 * This text was too slow: a loaded worker started the job and ran past its
 * limit. Trying again is unlikely to help.
 */
export class WorkerTimeout extends Error {}
/** A newer request replaced this one before it started. */
export class WorkerSuperseded extends Error {}
/**
 * The job never ran: no worker could be loaded, and the text is too long to
 * process inline or the inline code could not be loaded either. It says nothing about the text, and trying again may work.
 */
export class WorkerUnavailable extends Error {}
/**
 * A loaded worker crashed, or its reply was lost, during this job. The text
 * may or may not be the cause. The next job starts another worker.
 */
export class WorkerStopped extends Error {}

/**
 * Longest text scanned on the main thread when no worker loads. Emphasis is
 * quadratic in micromark: `*a_ ` repeated to this length takes about 0.2 s in
 * Chromium on Apple silicon, and 4.9 s at 49,000 characters. Format never
 * runs inline, since Prettier is several times slower on such text.
 */
export const INLINE_SCAN_MAX_UNITS = 10_000;

/** A worker that sends nothing for this long after its first job has not loaded. */
export const WORKER_LOAD_TIMEOUT_MS = 15_000;
// After the limit, messages that queued up while the page was busy get this
// long to arrive.
const LOAD_GRACE_MS = 250;

// Wait before trying a worker that failed to load again, doubling to a cap.
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

type WorkerReply<T> = { id: number; started?: true; result?: T; error?: string };

interface JobOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface Job<T> {
  id: number;
  text: string;
  timeoutMs: number | undefined;
  settled: boolean;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

interface ChannelOptions<T> {
  name: string;
  create: () => Worker;
  /** Main-thread fallback. Without it, jobs need a worker. */
  inline?: { maxUnits: number; run: (text: string) => Promise<T> };
  /** Keep only the newest waiting job. */
  latestOnly?: boolean;
}

// Runs one job at a time. The job's time limit starts when the worker reports
// that it began the job, so neither module loading nor jobs queued ahead
// count against it. Loading has its own limit. With `latestOnly`, there is
// one job in flight plus the latest pending.
class WorkerChannel<T> {
  private worker: Worker | null = null;
  // Whether the current worker has replied, which proves that it loaded.
  private loaded = false;
  private loadFailures = 0;
  private retryAt = 0;
  private lastWarning: string | null = null;
  private inlineTail: Promise<unknown> = Promise.resolve();
  /** With `latestOnly`, the inline job that has not started yet. */
  private inlineWaiting: Job<T> | null = null;
  private nextId = 0;
  private current: Job<T> | null = null;
  // Times the current job: first loading, if needed, then the work.
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Job<T>[] = [];

  constructor(private readonly options: ChannelOptions<T>) {}

  run(text: string, { timeoutMs, signal }: JobOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const settle = <V>(done: (value: V) => void) => (value: V) => {
        job.settled = true;
        signal?.removeEventListener("abort", onAbort);
        done(value);
      };
      const job: Job<T> = {
        id: ++this.nextId,
        text,
        timeoutMs,
        settled: false,
        resolve: settle(resolve),
        reject: settle(reject),
      };
      const onAbort = () => {
        job.reject(signal!.reason);
        this.queue = this.queue.filter((waiting) => waiting !== job);
        // Only terminating a worker stops a scan it has begun.
        if (this.release(job)) {
          this.dropWorker();
          this.pump();
        }
      };
      signal?.addEventListener("abort", onAbort);
      if (this.options.latestOnly) {
        for (const waiting of this.queue.splice(0))
          waiting.reject(new WorkerSuperseded("superseded"));
        this.supersedeInline();
      }
      this.queue.push(job);
      this.pump();
    });
  }

  /** Let the next job try the worker even if it failed to load recently. */
  retryNow() {
    this.retryAt = 0;
  }

  private pump() {
    while (!this.current) {
      const job = this.queue.shift();
      if (!job) return;
      const worker = this.ensure();
      if (!worker) {
        this.runInline(job);
        continue;
      }
      this.current = job;
      if (!this.loaded)
        this.timer = setTimeout(() => {
          this.timer = setTimeout(
            () => this.loadFailed("no response"),
            LOAD_GRACE_MS,
          );
        }, WORKER_LOAD_TIMEOUT_MS);
      worker.postMessage({ id: job.id, text: job.text });
    }
  }

  private supersedeInline() {
    this.inlineWaiting?.reject(new WorkerSuperseded("superseded"));
    this.inlineWaiting = null;
  }

  // One inline job per task, so a run of them leaves gaps for input.
  private runInline(job: Job<T>) {
    const { inline } = this.options;
    if (!inline || job.text.length > inline.maxUnits) {
      job.reject(new WorkerUnavailable("worker unavailable"));
      return;
    }
    if (this.options.latestOnly) {
      // After a failed load, the job it held and a newer one both land here.
      this.supersedeInline();
      this.inlineWaiting = job;
    }
    this.inlineTail = this.inlineTail
      .then(() => new Promise((resolve) => setTimeout(resolve, 0)))
      .then(() => {
        if (this.inlineWaiting === job) this.inlineWaiting = null;
        return job.settled ? undefined : inline.run(job.text).then(job.resolve);
      })
      .catch(job.reject);
  }

  /** Stop tracking `job` if it is the current one. */
  private release(job: Job<T> | null): job is Job<T> {
    if (!job || this.current !== job) return false;
    clearTimeout(this.timer);
    this.current = null;
    return true;
  }

  private dropWorker() {
    this.worker?.terminate();
    this.worker = null;
  }

  // Repeats of one problem are logged once until a job succeeds.
  private warn(problem: string, detail: string) {
    if (this.lastWarning === problem) return;
    this.lastWarning = problem;
    console.warn(`The ${this.options.name} worker ${problem} (${detail}).`);
  }

  // Finish the job without the worker and leave the worker alone for a while.
  private loadFailed(reason: string) {
    this.dropWorker();
    this.retryAt =
      performance.now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.loadFailures++);
    this.warn("could not load", reason);
    const job = this.current;
    if (this.release(job)) this.runInline(job);
    this.pump();
  }

  private ensure(): Worker | null {
    if (this.worker || performance.now() < this.retryAt) return this.worker;
    let worker: Worker;
    try {
      worker = this.options.create();
    } catch (error) {
      this.loadFailed(error instanceof Error ? error.message : "could not start");
      return null;
    }
    this.worker = worker;
    this.loaded = false;
    worker.onmessage = (event: MessageEvent<WorkerReply<T>>) => {
      if (this.worker !== worker) return;
      if (!this.loaded) {
        this.loaded = true;
        this.loadFailures = 0;
        clearTimeout(this.timer);
      }
      const { id, started, result, error } = event.data;
      const job = this.current;
      if (!job || job.id !== id) return;
      if (started) {
        if (job.timeoutMs !== undefined)
          this.timer = setTimeout(() => {
            // A stuck job: replace the worker and move on.
            if (!this.release(job)) return;
            this.dropWorker();
            job.reject(new WorkerTimeout("timeout"));
            this.pump();
          }, job.timeoutMs);
        return;
      }
      this.release(job);
      if (error || result === undefined) job.reject(new Error(error ?? "failed"));
      else {
        this.lastWarning = null;
        job.resolve(result);
      }
      this.pump();
    };
    // A worker that breaks after it loaded loses only its job, since text that
    // broke a worker must not run on the main thread. The next job starts
    // another worker.
    const stopped = (reason: string) => {
      this.dropWorker();
      this.warn("stopped", reason);
      const job = this.current;
      if (this.release(job)) job.reject(new WorkerStopped("worker stopped"));
      this.pump();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (this.worker !== worker) return;
      if (this.loaded) stopped(event.message || "unknown error");
      else this.loadFailed(event.message || "blocked or missing script");
    };
    // The worker replied, so it loaded, but the reply is lost. Chromium
    // ignores an `onmessageerror` property on workers.
    worker.addEventListener("messageerror", () => {
      if (this.worker === worker) stopped("unreadable reply");
    });
    return worker;
  }
}

const createScanWorker = () =>
  new Worker(new URL("../workers/scanWorker.ts", import.meta.url), { type: "module" });

const inlineScan = {
  maxUnits: INLINE_SCAN_MAX_UNITS,
  run: async (text: string) => {
    const { scanLinks } = await import("./linkScan").catch(() => {
      throw new WorkerUnavailable("inline scan unavailable");
    });
    return scanLinks(text);
  },
};

const formatChannel = new WorkerChannel<FormatResult>({
  name: "format",
  create: () =>
    new Worker(new URL("../workers/formatWorker.ts", import.meta.url), { type: "module" }),
});

const scanChannel = new WorkerChannel<LinkScanResult>({
  name: "link scan",
  create: createScanWorker,
  inline: inlineScan,
  latestOnly: true,
});

// A separate queue for library import: every body must be scanned, so no
// job is superseded, and an import never delays the Links panel.
const importScanChannel = new WorkerChannel<LinkScanResult>({
  name: "import scan",
  create: createScanWorker,
  inline: inlineScan,
});

// Scans an action waits for, such as a click on a link. Separate, so a newer
// scan for the Links panel can't replace one.
const actionScanChannel = new WorkerChannel<LinkScanResult>({
  name: "link action scan",
  create: createScanWorker,
  inline: inlineScan,
});

/** Formatting longer than this after it starts is abandoned. */
export const FORMAT_TIMEOUT_MS = 10_000;

/**
 * Prettier and the link comparison, always off the main thread. The user
 * asked for it, so it tries the worker even soon after a failed load.
 * Rejects with WorkerTimeout when formatting takes too long, or with
 * WorkerUnavailable when no worker loads.
 */
export function formatInWorker(
  text: string,
  timeoutMs = FORMAT_TIMEOUT_MS,
): Promise<FormatResult> {
  formatChannel.retryNow();
  return formatChannel.run(text, { timeoutMs });
}

/**
 * Note-link scan for the Links panel. Rejects with WorkerTimeout, with
 * WorkerSuperseded when a newer scan replaced it before it started, or with
 * WorkerUnavailable for a longer text when no worker loads.
 */
export function scanInWorker(
  text: string,
  timeoutMs = 5000,
): Promise<LinkScanResult> {
  return scanChannel.run(text, { timeoutMs });
}

/** Nothing else waits for these scans, so slow notes get more time. */
const ACTION_SCAN_TIMEOUT_MS = 30_000;
let lastActionScan: {
  text: string;
  result: Promise<LinkScanResult>;
  abort: AbortController;
} | null = null;

/**
 * Every link in `text` for an action the author just chose. Repeating it for
 * the same text reuses the result. Scanning another text ends this scan.
 */
export function scanForAction(text: string): Promise<LinkScanResult> {
  if (lastActionScan?.text === text) return lastActionScan.result;
  lastActionScan?.abort.abort();
  const abort = new AbortController();
  const result = actionScanChannel.run(text, {
    timeoutMs: ACTION_SCAN_TIMEOUT_MS,
    signal: abort.signal,
  });
  const scan = { text, result, abort };
  lastActionScan = scan;
  result.catch(() => {
    if (lastActionScan === scan) lastActionScan = null;
  });
  return result;
}

/** Call once when an import starts, so it tries a worker that failed before. */
export function retryImportScanWorker(): void {
  importScanChannel.retryNow();
}

/**
 * Bound note-link targets of an archived body, in source order with
 * duplicates removed. Rejects with WorkerTimeout after `timeoutMs`, with
 * WorkerUnavailable for a longer body when no worker loads, or with the
 * signal's reason as soon as it aborts, which also stops a running scan.
 */
export async function scanImportTargets(
  text: string,
  { timeoutMs = 30_000, signal }: JobOptions = {},
): Promise<string[]> {
  const { tokens } = await importScanChannel.run(text, { timeoutMs, signal });
  const targets = new Set<string>();
  for (const token of tokens)
    if (token.kind === "bound" && token.targetId) targets.add(token.targetId);
  return [...targets];
}
