// Request/response wrappers for the format and link-scan workers. Vite
// bundles each worker as a same-origin script, which the desktop CSP
// (`script-src 'self'`) allows. If a worker cannot start, work runs inline.
import type { FormatResult } from "./formatMarkdown";
import type { LinkScanResult } from "./linkScan";

interface Job<T> {
  id: number;
  text: string;
  timeoutMs: number | undefined;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/** The job ran longer than its limit after the worker started it. */
export class WorkerTimeout extends Error {}
/** A newer request replaced this one before it started. */
export class WorkerSuperseded extends Error {}

type WorkerReply<T> = { id: number; started?: true; result?: T; error?: string };

// Runs one job at a time. The time limit starts when the worker reports
// that it began the job, so neither module loading nor jobs queued ahead
// count against it. With `latestOnly`, only the newest waiting job is kept:
// one in flight plus the latest pending.
class WorkerChannel<T> {
  private worker: Worker | null = null;
  private failed = false;
  private nextId = 0;
  private current: Job<T> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Job<T>[] = [];

  constructor(
    private readonly create: () => Worker,
    private readonly inline: (text: string) => Promise<T>,
    private readonly latestOnly = false,
  ) {}

  run(text: string, timeoutMs?: number): Promise<T> {
    if (!this.ensure()) return this.inline(text);
    return new Promise<T>((resolve, reject) => {
      const job = { id: ++this.nextId, text, timeoutMs, resolve, reject };
      if (this.latestOnly)
        for (const waiting of this.queue.splice(0))
          waiting.reject(new WorkerSuperseded("superseded"));
      this.queue.push(job);
      this.pump();
    });
  }

  private pump() {
    if (this.current) return;
    const job = this.queue.shift();
    if (!job) return;
    const worker = this.ensure();
    if (!worker) {
      // The worker failed to load: finish this and later jobs inline.
      this.inline(job.text).then(job.resolve, job.reject);
      this.pump();
      return;
    }
    this.current = job;
    worker.postMessage({ id: job.id, text: job.text });
  }

  private settle(job: Job<T>) {
    if (this.current !== job) return false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.current = null;
    return true;
  }

  private ensure(): Worker | null {
    if (this.worker || this.failed) return this.worker;
    try {
      const worker = this.create();
      worker.onmessage = (event: MessageEvent<WorkerReply<T>>) => {
        const { id, started, result, error } = event.data;
        const job = this.current;
        if (!job || job.id !== id) return;
        if (started) {
          if (job.timeoutMs !== undefined)
            this.timer = setTimeout(() => {
              // A stuck job: replace the worker and move on.
              if (!this.settle(job)) return;
              this.worker?.terminate();
              this.worker = null;
              job.reject(new WorkerTimeout("timeout"));
              this.pump();
            }, job.timeoutMs);
          return;
        }
        this.settle(job);
        if (error || result === undefined) job.reject(new Error(error ?? "failed"));
        else job.resolve(result);
        this.pump();
      };
      // A worker that fails to load (for example, blocked by policy) falls
      // back to inline work for its job and every later one.
      worker.onerror = (event) => {
        event.preventDefault();
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        this.failed = true;
        const job = this.current;
        if (job && this.settle(job)) this.inline(job.text).then(job.resolve, job.reject);
        this.pump();
      };
      this.worker = worker;
    } catch {
      this.failed = true;
    }
    return this.worker;
  }
}

const formatChannel = new WorkerChannel<FormatResult>(
  () =>
    new Worker(new URL("../workers/formatWorker.ts", import.meta.url), {
      type: "module",
    }),
  async (text) => (await import("./formatMarkdown")).formatMarkdown(text),
);

const scanChannel = new WorkerChannel<LinkScanResult>(
  () =>
    new Worker(new URL("../workers/scanWorker.ts", import.meta.url), {
      type: "module",
    }),
  async (text) => (await import("./linkScan")).scanLinks(text),
  true,
);

/** Formatting longer than this after it starts is abandoned. */
export const FORMAT_TIMEOUT_MS = 10_000;

/**
 * Prettier and the link comparison, off the main thread when possible.
 * Rejects with WorkerTimeout when formatting takes too long.
 */
export function formatInWorker(
  text: string,
  timeoutMs = FORMAT_TIMEOUT_MS,
): Promise<FormatResult> {
  return formatChannel.run(text, timeoutMs);
}

/**
 * Note-link scan for the Links panel. Rejects with WorkerTimeout, or with
 * WorkerSuperseded when a newer scan replaced it before it started.
 */
export function scanInWorker(
  text: string,
  timeoutMs = 5000,
): Promise<LinkScanResult> {
  return scanChannel.run(text, timeoutMs);
}

// A separate queue for library import: every body must be scanned, so no
// job is superseded, and an import never delays the Links panel.
const importScanChannel = new WorkerChannel<LinkScanResult>(
  () =>
    new Worker(new URL("../workers/scanWorker.ts", import.meta.url), {
      type: "module",
    }),
  async (text) => (await import("./linkScan")).scanLinks(text),
);

/**
 * Bound note-link targets of an archived body, in source order with
 * duplicates removed. Rejects with WorkerTimeout after `timeoutMs`.
 */
export async function scanImportTargets(
  text: string,
  timeoutMs = 30_000,
): Promise<string[]> {
  const { tokens } = await importScanChannel.run(text, timeoutMs);
  const targets = new Set<string>();
  for (const token of tokens)
    if (token.kind === "bound" && token.targetId) targets.add(token.targetId);
  return [...targets];
}
