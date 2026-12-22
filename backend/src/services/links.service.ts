// Offline note-link index. SQLite triggers enqueue a source in the same
// transaction as every insert or markdown change (see sqlite.ts). This
// service drains that queue in the background, outside the save path:
// capture a body, parse it off the main thread, then replace the source's
// occurrences and clear its pending flag only if the source is unchanged.
// Index maintenance never touches notes, revisions, sync or embedding state.
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import {
  NOTE_LINK_PARSER_VERSION,
  PARSE_HEAP_MB,
  exceedsParseBound,
  exceedsParseMemory,
  isObjectIdHex,
  MAX_PARAGRAPH_UNITS,
  mayContainNoteLinkSyntax,
  projectScannedLinks,
  scanNoteLinks,
  type MalformedNoteLinkReason,
} from "@inkleaf/note-links";
import { getSqlite, LINK_INDEX_TRIGGERS } from "../db/sqlite.js";

export interface IndexedOccurrence {
  ordinal: number;
  targetId: string | null;
  label: string;
  start: number;
  end: number;
}

export interface IndexedMalformed {
  ordinal: number;
  reason: MalformedNoteLinkReason;
  /** Visible link text from the parser, empty when there is none. */
  label: string;
  start: number;
  end: number;
}

export interface ParsedLinks {
  occurrences: IndexedOccurrence[];
  malformed: IndexedMalformed[];
}

/** Parses one body. Rejects with a `LinkIndexError` code on failure. */
export type LinkParser = (markdown: string) => Promise<ParsedLinks>;

export type LinkIndexFailure =
  | "timeout"
  | "out-of-memory"
  | "parse-error"
  | "worker-exit"
  | "storage-error";

export class LinkIndexError extends Error {
  constructor(readonly code: LinkIndexFailure | "stopped") {
    super(`Link indexing ${code}`);
  }
}

/** The body itself is beyond the parse limits, so trying again won't help. */
export function isTooLargeToParse(error: unknown): boolean {
  return (
    error instanceof LinkIndexError &&
    (error.code === "timeout" || error.code === "out-of-memory")
  );
}

// micromark is superlinear on giant paragraphs (about 13 s for a 1 MB
// paragraph), so parsing runs in a worker thread. A body that exceeds the
// timeout or the worker's heap is marked too large instead of being retried.
const PARSE_TIMEOUT_MS = 60_000;
// Thread startup and loading the parser, timed separately from parsing.
const STARTUP_TIMEOUT_MS = 15_000;
const BATCH_SIZE = 32;
// Main-thread work between yields when many bodies skip the parser.
const SLICE_MS = 12;
const POLL_MS = 1_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60 * 60_000;
// Displayed characters kept on each side of an excerpt, and the raw source
// rendered on each side to find them.
const CONTEXT_RADIUS = 48;
const CONTEXT_LOOKAROUND = 400;
const BACKLINK_OCCURRENCES_PER_SOURCE = 20;

/**
 * Version of what this service stores per occurrence beyond the parser's
 * output, such as excerpts. Bump it when that changes, so startup rebuilds
 * the index. Stored in link_index_state.format_version.
 * 2: excerpts show labels instead of link syntax; malformed ranges stored.
 */
export const LINK_INDEX_FORMAT_VERSION = 2;

// Versions a too_large marker was recorded under.
const INDEX_VERSIONS = `${NOTE_LINK_PARSER_VERSION}:${LINK_INDEX_FORMAT_VERSION}`;

export function retryDelay(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

// ---------------------------------------------------------------------------
// Parsing in a worker thread

// Plain CommonJS evaluated in the worker. It loads the compiled package, so
// it works the same under tsx, the test runner and the built backend. It
// reports readiness once the parser has loaded, so per-parse timeouts never
// include thread startup or module loading. The memory estimate can take most
// of a second for 8 MiB, so it runs here too.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
import(workerData.parserUrl).then(
  ({ scanNoteLinks, exceedsParseMemory }) => {
    parentPort.on("message", ({ id, markdown }) => {
      try {
        if (exceedsParseMemory(markdown, workerData.heapMb)) {
          parentPort.postMessage({ id, tooDense: true });
          return;
        }
        const scan = scanNoteLinks(markdown);
        const rows = scan.occurrences.map((o) => [o.ordinal, o.targetId, o.label, o.start, o.end]);
        const malformed = scan.malformed.map((m) => [m.reason, m.label, m.start, m.end]);
        parentPort.postMessage({ id, rows, malformed });
      } catch {
        parentPort.postMessage({ id, failed: true });
      }
    });
    parentPort.postMessage({ ready: true });
  },
  () => parentPort.postMessage({ ready: false }),
);
`;

type WorkerRow = [number, string | null, string, number, number];
type WorkerMalformed = [MalformedNoteLinkReason, string, number, number];
type WorkerMessage =
  | { ready: boolean }
  | {
      id: number;
      rows?: WorkerRow[];
      malformed?: WorkerMalformed[];
      failed?: boolean;
      tooDense?: boolean;
    };
interface Waiter {
  resolve: (parsed: ParsedLinks) => void;
  reject: (error: LinkIndexError) => void;
  timer: NodeJS.Timeout;
}
interface WorkerHandle {
  worker: Worker;
  /** Settles when the parser has loaded, or rejects if the worker fails. */
  ready: Promise<void>;
  markReady: () => void;
  markFailed: (error: LinkIndexError) => void;
  startupTimer: NodeJS.Timeout;
}

/** Parses in one long-lived worker thread, one body at a time. */
export class ParseWorker {
  constructor(
    private readonly timeoutMs = PARSE_TIMEOUT_MS,
    private readonly startupTimeoutMs = STARTUP_TIMEOUT_MS,
    private readonly parserUrl = import.meta.resolve("@inkleaf/note-links"),
    // Explicit, so a note is indexed or refused alike on every computer.
    private readonly heapMb = PARSE_HEAP_MB,
  ) {}
  private current: WorkerHandle | null = null;
  private nextId = 0;
  private waiters = new Map<number, Waiter>();
  private busy = 0;
  private unavailable = false;
  private last: Promise<unknown> = Promise.resolve();
  private stops = 0;

  /** Waits for earlier parses, so a failure only concerns the body in progress. */
  parse(markdown: string): Promise<ParsedLinks> {
    const stops = this.stops;
    const result = this.last.then(() => {
      if (this.stops !== stops) throw new LinkIndexError("stopped");
      return this.run(markdown);
    });
    this.last = result.catch(() => {});
    return result;
  }

  private async run(markdown: string): Promise<ParsedLinks> {
    const handle = this.ensure();
    if (!handle) {
      if (exceedsParseMemory(markdown, this.heapMb))
        throw new LinkIndexError("out-of-memory");
      return parseInline(markdown);
    }
    // Keep the process alive only while a parse is starting or in flight.
    this.busy++;
    handle.worker.ref();
    try {
      await handle.ready;
      if (this.current !== handle) throw new LinkIndexError("worker-exit");
      return await new Promise<ParsedLinks>((resolve, reject) => {
        const id = ++this.nextId;
        const timer = setTimeout(() => {
          // The worker is stuck in a synchronous parse. Replace it.
          this.fail(handle, new LinkIndexError("timeout"));
        }, this.timeoutMs);
        timer.unref();
        this.waiters.set(id, { resolve, reject, timer });
        handle.worker.postMessage({ id, markdown });
      });
    } finally {
      if (--this.busy === 0 && this.current === handle) handle.worker.unref();
    }
  }

  terminate(): void {
    this.stops++;
    if (this.current) this.fail(this.current, new LinkIndexError("stopped"));
  }

  private ensure(): WorkerHandle | null {
    if (this.current || this.unavailable) return this.current;
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: this.heapMb },
        workerData: { parserUrl: this.parserUrl, heapMb: this.heapMb },
      });
    } catch (error) {
      this.fallBackInline((error as Error).name);
      return null;
    }
    worker.unref();
    let markReady!: () => void;
    let markFailed!: (error: LinkIndexError) => void;
    const ready = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      markFailed = reject;
    });
    // Rejections reach every awaiting parse; never report them unhandled.
    ready.catch(() => {});
    const handle: WorkerHandle = {
      worker,
      ready,
      markReady,
      markFailed,
      startupTimer: setTimeout(
        () => this.fail(handle, new LinkIndexError("worker-exit")),
        this.startupTimeoutMs,
      ),
    };
    handle.startupTimer.unref();
    worker.on("message", (message: WorkerMessage) => {
      if (this.current !== handle) return;
      if ("ready" in message) {
        clearTimeout(handle.startupTimer);
        // A load failure is retried with a fresh worker after the queue's
        // backoff, like any other worker exit.
        if (message.ready) handle.markReady();
        else this.fail(handle, new LinkIndexError("worker-exit"));
        return;
      }
      const waiter = this.waiters.get(message.id);
      if (!waiter) return;
      this.waiters.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.tooDense) {
        waiter.reject(new LinkIndexError("out-of-memory"));
        return;
      }
      if (message.failed || !message.rows) {
        waiter.reject(new LinkIndexError("parse-error"));
        return;
      }
      waiter.resolve({
        occurrences: message.rows.map(
          ([ordinal, targetId, label, start, end]) => ({
            ordinal,
            targetId,
            label,
            start,
            end,
          }),
        ),
        malformed: (message.malformed ?? []).map(
          ([reason, label, start, end], ordinal) => ({
            ordinal,
            reason,
            label,
            start,
            end,
          }),
        ),
      });
    });
    // Late events from a replaced worker are ignored inside fail().
    worker.on("error", (error: NodeJS.ErrnoException) => {
      // Without a body to parse, running out of memory isn't any note's fault.
      const parsing = this.current === handle && this.waiters.size > 0;
      const outOfMemory = parsing && error.code === "ERR_WORKER_OUT_OF_MEMORY";
      this.fail(handle, new LinkIndexError(outOfMemory ? "out-of-memory" : "worker-exit"));
    });
    worker.on("exit", () =>
      this.fail(handle, new LinkIndexError("worker-exit")),
    );
    this.current = handle;
    return handle;
  }

  // Only when threads cannot be created at all. Parsing still works on the
  // main thread, just without isolation.
  private fallBackInline(reason: string): void {
    console.warn(
      `Links: parser worker unavailable (${reason}); parsing inline`,
    );
    this.unavailable = true;
  }

  private fail(handle: WorkerHandle, error: LinkIndexError): void {
    if (this.current !== handle) return;
    this.current = null;
    clearTimeout(handle.startupTimer);
    handle.markFailed(error);
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
    void handle.worker.terminate();
  }
}

/** Same result as the worker, on the calling thread. */
export function parseInline(markdown: string): ParsedLinks {
  try {
    const scan = scanNoteLinks(markdown);
    return {
      occurrences: scan.occurrences.map((o) => ({
        ordinal: o.ordinal,
        targetId: o.targetId,
        label: o.label,
        start: o.start,
        end: o.end,
      })),
      malformed: scan.malformed.map((m, ordinal) => ({
        ordinal,
        reason: m.reason,
        label: m.label,
        start: m.start,
        end: m.end,
      })),
    };
  } catch {
    throw new LinkIndexError("parse-error");
  }
}

const parseWorker = new ParseWorker();
const workerParser: LinkParser = (markdown) => parseWorker.parse(markdown);
let parser: LinkParser = workerParser;

/**
 * Parses one body off the main thread with the indexer's parser, for request
 * handlers that must verify a token before editing. Rejects with
 * a `LinkIndexError` that `isTooLargeToParse` for bodies beyond the limits.
 */
export function parseLinksForEdit(markdown: string): Promise<ParsedLinks> {
  if (!mayContainNoteLinkSyntax(markdown))
    return Promise.resolve({ occurrences: [], malformed: [] });
  if (exceedsParseBound(markdown))
    return Promise.reject(new LinkIndexError("timeout"));
  return parser(markdown);
}

/** Test hook: replace the parser, or restore the worker parser with null. */
export function setLinkParser(next: LinkParser | null): void {
  parser = next ?? workerParser;
}

// ---------------------------------------------------------------------------
// Queue

// Changes whenever indexed rows or state change, so clients can tell when a
// links panel needs refreshing. Starts from the clock to differ across
// restarts.
let revision = Date.now();
let started = false;
let stopping = false;
let pollTimer: NodeJS.Timeout | undefined;
let draining: Promise<void> | null = null;
let rerun = false;

function rollback(db: ReturnType<typeof getSqlite>) {
  try {
    db.exec("ROLLBACK");
  } catch {
    // No transaction was open.
  }
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

interface CapturedSource {
  markdown: string;
  search_fresh: number;
  updated_at: number;
  generation: number;
  indexed_hash: string | null;
  parser_version: number | null;
  format_version: number | null;
}

export type ProcessResult =
  "indexed" | "stale" | "failed" | "too-large" | "gone" | "stopped" | "busy";

// Another connection (an older build sharing the file, a backup tool) holds
// the write lock. Every statement may wait busy_timeout on the event loop,
// so pause the whole indexer instead of retrying each source and each poll.
const BUSY_BASE_MS = 5_000;
const BUSY_MAX_MS = 60_000;
let busyDelay = 0;
let busyUntil = 0;

export function isBusyError(error: unknown): boolean {
  const code = (error as { errcode?: number } | null)?.errcode;
  return typeof code === "number" && (code & 0xff) === 5; // SQLITE_BUSY*
}

function noteBusy(): void {
  busyDelay = Math.min(busyDelay ? busyDelay * 2 : BUSY_BASE_MS, BUSY_MAX_MS);
  busyUntil = Date.now() + busyDelay;
  console.warn(
    `Links: the database is locked by another connection; pausing indexing for ${busyDelay / 1000}s`,
  );
}

/** Test hook: clear the lock backoff. */
export function resetLinkIndexBackoff(): void {
  busyDelay = 0;
  busyUntil = 0;
}

/** Indexes one pending source. Exported for tests. */
export async function indexSource(id: string): Promise<ProcessResult> {
  const db = getSqlite();
  const source = db
    .prepare(
      `SELECT n.markdown, n.search_source IS n.markdown AS search_fresh, n.updated_at,
         s.generation, s.indexed_hash,
         s.parser_version, s.format_version
       FROM link_index_state s JOIN notes n ON n.id = s.source_id
       WHERE s.source_id = ? AND s.pending = 1`,
    )
    .get(id) as unknown as CapturedSource | undefined;
  if (!source) return "gone";

  const hash = sha256(source.markdown);
  // null keeps the existing rows: they already describe this exact body.
  let parsed: ParsedLinks | null;
  const mayLink = mayContainNoteLinkSyntax(source.markdown);
  if (
    source.parser_version === NOTE_LINK_PARSER_VERSION &&
    source.format_version === LINK_INDEX_FORMAT_VERSION &&
    source.indexed_hash === hash &&
    // A missing or stale search projection needs the parse again.
    (!mayLink || source.search_fresh === 1)
  ) {
    parsed = null;
  } else if (!mayLink) {
    parsed = { occurrences: [], malformed: [] };
  } else if (exceedsParseBound(source.markdown)) {
    return markTooLarge(id, source);
  } else {
    try {
      parsed = await parser(source.markdown);
    } catch (error) {
      const code = error instanceof LinkIndexError ? error.code : "parse-error";
      if (code === "stopped" || stopping) return "stopped";
      if (isTooLargeToParse(error)) return markTooLarge(id, source);
      return recordFailure(id, source.generation, code) ? "failed" : "busy";
    }
  }

  try {
    const committed = commit(id, source, hash, parsed);
    busyDelay = 0;
    return committed ? "indexed" : "stale";
  } catch (error) {
    if (isBusyError(error)) {
      noteBusy();
      return "busy";
    }
    console.error(
      `Links: could not store the index for note ${id} (${(error as { code?: string }).code ?? "error"})`,
    );
    return recordFailure(id, source.generation, "storage-error")
      ? "failed"
      : "busy";
  }
}

// Replaces the occurrences and clears pending in one transaction, only if no
// newer write was enqueued and the body still matches what was parsed. A
// timestamp-only bump keeps the same body and commits at the new version.
function commit(
  id: string,
  source: CapturedSource,
  hash: string,
  parsed: ParsedLinks | null,
): boolean {
  // Excerpts are rendered before taking the write lock.
  const rows = parsed && indexRows(source.markdown, parsed);
  const db = getSqlite();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db
      .prepare(
        `SELECT n.updated_at FROM link_index_state s JOIN notes n ON n.id = s.source_id
         WHERE s.source_id = ? AND s.pending = 1 AND s.generation = ?
           AND (n.updated_at = ? OR n.markdown = ?)`,
      )
      .get(id, source.generation, source.updated_at, source.markdown) as
      { updated_at: number } | undefined;
    if (!current) {
      db.exec("ROLLBACK");
      return false;
    }
    if (parsed) {
      // FTS indexes this instead of the raw body (see ensureSearchIndex).
      const projected = projectScannedLinks(source.markdown, parsed);
      writeSearchText(id, source.markdown, projected);
    }
    if (rows) {
      db.prepare("DELETE FROM note_links WHERE source_id = ?").run(id);
      db.prepare("DELETE FROM note_link_malformed WHERE source_id = ?").run(id);
      const insert = db.prepare(
        `INSERT INTO note_links (source_id, ordinal, target_id, label, start_offset, end_offset,
           context_before, context_text, context_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows.links)
        insert.run(
          id,
          r.ordinal,
          r.targetId,
          r.label,
          r.start,
          r.end,
          ...r.context,
        );
      const insertMalformed = db.prepare(
        `INSERT INTO note_link_malformed (source_id, ordinal, reason, label, start_offset, end_offset,
           context_before, context_text, context_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows.malformed)
        insertMalformed.run(
          id,
          r.ordinal,
          r.reason,
          r.label,
          r.start,
          r.end,
          ...r.context,
        );
    }
    db.prepare(
      `UPDATE link_index_state SET pending = 0, indexed_version = ?, indexed_hash = ?,
         parser_version = ?, format_version = ?, attempts = 0, retry_at = NULL,
         last_error = NULL, too_large_generation = NULL, too_large_versions = NULL
       WHERE source_id = ? AND generation = ?`,
    ).run(
      current.updated_at,
      hash,
      NOTE_LINK_PARSER_VERSION,
      LINK_INDEX_FORMAT_VERSION,
      id,
      source.generation,
    );
    db.exec("COMMIT");
  } catch (error) {
    rollback(db);
    throw error;
  }
  revision++;
  return true;
}

type StoredContext = [string | null, string | null, string | null];

// Rows for one parsed body, with excerpts rendered from that same body.
function indexRows(markdown: string, parsed: ParsedLinks) {
  const malformedLabels = parsed.malformed.map(malformedLabel);
  const spans: ExcerptSpan[] = [
    ...parsed.occurrences.map((o) => ({
      start: o.start,
      end: o.end,
      display: o.label,
    })),
    ...parsed.malformed.map((m, i) => ({
      start: m.start,
      end: m.end,
      display: malformedLabels[i],
    })),
  ].sort((a, b) => a.start - b.start);
  const stored = (context: OccurrenceContext | null): StoredContext => [
    context?.before ?? null,
    context?.text ?? null,
    context?.after ?? null,
  ];
  return {
    links: parsed.occurrences.map((o) => ({
      ...o,
      context: stored(
        occurrenceContext(markdown, o.start, o.end, { spans, text: o.label }),
      ),
    })),
    // A malformed range keeps its raw source as the excerpt text: that text
    // is what needs repair. Neighboring links still render as labels.
    malformed: parsed.malformed.map((m, i) => ({
      ...m,
      label: malformedLabels[i],
      context: stored(occurrenceContext(markdown, m.start, m.end, { spans })),
    })),
  };
}

// Labels come from the parser, so a destination or title never leaks in.
// Long ones are capped like excerpt text.
function malformedLabel(m: IndexedMalformed): string {
  const label = collapse(m.label);
  return label.length > 160
    ? label.slice(0, keepPairs(label, 159)) + "…"
    : label;
}

// The parse bound is shared with the webview (library import preview).
export { MAX_PARAGRAPH_UNITS, exceedsParseBound };

// Stops retrying this exact body: it keeps its previous rows and becomes
// eligible again when a newer write bumps the generation, or on a rebuild.
// Search text for a note, kept with the body it was built from (both NULL
// when it equals the body). Written only while the body is unchanged, and
// never touches timestamps or sync flags.
function writeSearchText(id: string, markdown: string, projected: string) {
  const same = projected === markdown;
  getSqlite()
    .prepare(
      `UPDATE notes SET search_markdown = ?, search_source = ?
       WHERE id = ? AND markdown = ?
         AND (search_markdown IS NOT ? OR search_source IS NOT ?)`,
    )
    .run(
      same ? null : projected,
      same ? null : markdown,
      id,
      markdown,
      same ? null : projected,
      same ? null : markdown,
    );
}

// Without a parse, drop internal destinations textually so FTS still never
// matches them. Labels and brackets stay, which is harmless for search.
const INTERNAL_DESTINATION = /<?inkleaf:[^\s)>\]"']*>?/gi;

function markTooLarge(id: string, source: CapturedSource): ProcessResult {
  const { generation } = source;
  try {
    if (/inkleaf:/i.test(source.markdown))
      writeSearchText(
        id,
        source.markdown,
        source.markdown.replace(INTERNAL_DESTINATION, ""),
      );
    const changed = getSqlite()
      .prepare(
        `UPDATE link_index_state SET too_large_generation = generation, too_large_versions = ?,
           last_error = 'too-large', retry_at = NULL
         WHERE source_id = ? AND generation = ? AND pending = 1`,
      )
      .run(INDEX_VERSIONS, id, generation).changes;
    if (changed) {
      revision++;
      console.warn(
        `Links: note ${id} is too large to index; keeping its previous links`,
      );
    }
    return "too-large";
  } catch (error) {
    if (isBusyError(error)) {
      noteBusy();
      return "busy";
    }
    return "failed";
  }
}

// Keeps the previous rows readable and delays this source so a malformed or
// pathological document cannot starve the queue. A newer write resets it.
function recordFailure(
  id: string,
  generation: number,
  code: LinkIndexFailure,
): boolean {
  try {
    const db = getSqlite();
    const row = db
      .prepare(
        "SELECT attempts FROM link_index_state WHERE source_id = ? AND generation = ? AND pending = 1",
      )
      .get(id, generation) as { attempts: number } | undefined;
    if (!row) return true;
    const attempts = row.attempts + 1;
    const delay = retryDelay(attempts);
    db.prepare(
      `UPDATE link_index_state SET attempts = ?, retry_at = ?, last_error = ?
       WHERE source_id = ? AND generation = ? AND pending = 1`,
    ).run(attempts, Date.now() + delay, code, id, generation);
    revision++;
    // Never log note content.
    console.warn(
      `Links: indexing note ${id} failed (${code}); retrying in ${Math.round(delay / 1000)}s`,
    );
    return true;
  } catch (error) {
    // The row stays pending and is picked up by a later pass.
    if (isBusyError(error)) {
      noteBusy();
      return false;
    }
    return true;
  }
}

function dueSources(limit: number): string[] {
  return (
    getSqlite()
      .prepare(
        `SELECT s.source_id AS id FROM link_index_state s JOIN notes n ON n.id = s.source_id
         WHERE s.pending = 1 AND (s.retry_at IS NULL OR s.retry_at <= ?)
           AND s.too_large_generation IS NOT s.generation
         ORDER BY s.attempts, n.updated_at DESC LIMIT ?`,
      )
      .all(Date.now(), limit) as unknown as { id: string }[]
  ).map((r) => r.id);
}

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Processes due sources in bounded batches until none remain, or until
 * `limit` sources were attempted. Yields to the event loop between batches
 * and whenever main-thread work exceeds a short slice. Returns the number of
 * sources attempted.
 */
export async function drainLinkIndex(
  options: { limit?: number; active?: () => boolean } = {},
): Promise<number> {
  const limit = options.limit ?? Infinity;
  const active = options.active ?? (() => true);
  let attempted = 0;
  // A source that keeps losing its version race, or whose failure could not
  // be recorded, waits for the next pass instead of spinning this one.
  const tries = new Map<string, number>();
  while (attempted < limit && active() && Date.now() >= busyUntil) {
    let due: string[];
    try {
      due = dueSources(Math.min(BATCH_SIZE, limit - attempted));
    } catch (error) {
      if (!isBusyError(error)) throw error;
      noteBusy();
      break;
    }
    const batch = due.filter((id) => (tries.get(id) ?? 0) < 3);
    if (!batch.length) break;
    let sliceStart = performance.now();
    for (const id of batch) {
      if (!active()) break;
      attempted++;
      const result = await indexSource(id);
      if (result === "stopped" || result === "busy") return attempted;
      tries.set(id, (tries.get(id) ?? 0) + 1);
      if (performance.now() - sliceStart > SLICE_MS) {
        await yieldToEventLoop();
        sliceStart = performance.now();
      }
    }
    await yieldToEventLoop();
  }
  return attempted;
}

function runBackgroundDrain(): void {
  if (!started || Date.now() < busyUntil) return;
  if (!recovered && !tryRecover()) return;
  if (draining) {
    rerun = true;
    return;
  }
  draining = (async () => {
    try {
      do {
        rerun = false;
        await drainLinkIndex({ active: () => started });
      } while (rerun && started);
    } catch (error) {
      console.error(`Links: indexing pass failed (${(error as Error).name})`);
    } finally {
      draining = null;
    }
  })();
}

/** Nudges the background indexer after a local write or sync pull. */
export function requestLinkIndex(): void {
  if (started) setImmediate(runBackgroundDrain);
}

export interface RecoveryReport {
  missingTriggers: string[];
  enqueued: number;
  removedOrphans: number;
}

/**
 * Startup repair. Enqueues notes without state, rows indexed by another
 * parser version, and rows whose indexed version no longer matches the note
 * (an edit that bypassed the triggers, for example while they were missing).
 * Pending rows from an interrupted run stay queued as they are.
 */
export function recoverLinkIndex(): RecoveryReport {
  const db = getSqlite();
  const present = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
        .all() as unknown as { name: string }[]
    ).map((r) => r.name),
  );
  const missingTriggers = LINK_INDEX_TRIGGERS.filter(
    (name) => !present.has(name),
  );
  if (missingTriggers.length)
    console.error(`Links: missing triggers ${missingTriggers.join(", ")}`);

  db.exec("BEGIN IMMEDIATE");
  try {
    const removedOrphans =
      Number(
        db
          .prepare(
            "DELETE FROM note_links WHERE source_id NOT IN (SELECT id FROM notes)",
          )
          .run().changes,
      ) +
      Number(
        db
          .prepare(
            "DELETE FROM note_link_malformed WHERE source_id NOT IN (SELECT id FROM notes)",
          )
          .run().changes,
      ) +
      Number(
        db
          .prepare(
            "DELETE FROM link_index_state WHERE source_id NOT IN (SELECT id FROM notes)",
          )
          .run().changes,
      );
    const added = Number(
      db
        .prepare(
          "INSERT OR IGNORE INTO link_index_state (source_id, pending, generation) SELECT id, 1, 1 FROM notes",
        )
        .run().changes,
    );
    const outdated = Number(
      db
        .prepare(
          `UPDATE link_index_state SET pending = 1, generation = generation + 1,
             attempts = 0, retry_at = NULL, last_error = NULL
           WHERE pending = 0 AND (parser_version IS NOT ? OR format_version IS NOT ?
             OR indexed_version IS NOT (SELECT updated_at FROM notes WHERE notes.id = source_id))`,
        )
        .run(NOTE_LINK_PARSER_VERSION, LINK_INDEX_FORMAT_VERSION).changes,
    );
    // A body that was too large for an older parser or format gets another
    // try: the new version may parse it within the limits.
    const retried = Number(
      db
        .prepare(
          `UPDATE link_index_state SET generation = generation + 1, attempts = 0,
             retry_at = NULL, last_error = NULL, too_large_generation = NULL,
             too_large_versions = NULL
           WHERE pending = 1 AND too_large_generation IS generation
             AND too_large_versions IS NOT ?`,
        )
        .run(INDEX_VERSIONS).changes,
    );
    db.exec("COMMIT");
    if (added + outdated + retried + removedOrphans) revision++;
    return {
      missingTriggers,
      enqueued: added + outdated + retried,
      removedOrphans,
    };
  } catch (error) {
    rollback(db);
    throw error;
  }
}

/** Explicit repair: reparse every source, keeping current rows until then. */
export function rebuildLinkIndex(): number {
  const db = getSqlite();
  db.exec("BEGIN IMMEDIATE");
  let count: number;
  try {
    db.exec(
      "INSERT OR IGNORE INTO link_index_state (source_id, pending, generation) SELECT id, 1, 1 FROM notes",
    );
    count = Number(
      db
        .prepare(
          `UPDATE link_index_state SET pending = 1, generation = generation + 1,
             indexed_hash = NULL, attempts = 0, retry_at = NULL, last_error = NULL`,
        )
        .run().changes,
    );
    db.exec("COMMIT");
  } catch (error) {
    rollback(db);
    throw error;
  }
  revision++;
  requestLinkIndex();
  return count;
}

// Startup repair must not keep the backend from serving notes. If it fails,
// for example while another process holds a write lock, it retries on the
// next poll before any draining.
let recovered = false;
function tryRecover(): RecoveryReport | null {
  try {
    const report = recoverLinkIndex();
    recovered = true;
    if (report.enqueued)
      console.log(`Links: ${report.enqueued} notes queued for link indexing`);
    return report;
  } catch (error) {
    if (isBusyError(error)) noteBusy();
    else
      console.error(
        `Links: startup check failed (${(error as { code?: string }).code ?? "error"}); will retry`,
      );
    return null;
  }
}

export function startLinkIndexer(): RecoveryReport | null {
  if (started) return null;
  recovered = false;
  const report = tryRecover();
  started = true;
  stopping = false;
  pollTimer = setInterval(runBackgroundDrain, POLL_MS);
  pollTimer.unref();
  runBackgroundDrain();
  return report;
}

/** Stops polling and the worker. Pending work resumes on the next start. */
export async function stopLinkIndexer(): Promise<void> {
  started = false;
  stopping = true;
  clearInterval(pollTimer);
  pollTimer = undefined;
  parseWorker.terminate();
  await draining;
  stopping = false;
}

// ---------------------------------------------------------------------------
// Reads

export interface LinkIndexStatus {
  parserVersion: number;
  formatVersion: number;
  revision: number;
  running: boolean;
  /** Set while another connection holds the write lock. */
  pausedUntil: string | null;
  total: number;
  /** Waiting to be indexed, excluding `tooLarge`. */
  pending: number;
  /** Pending sources waiting to retry after a failure. */
  failed: number;
  /** Sources skipped until their markdown changes. */
  tooLarge: number;
}

export function getLinkIndexStatus(): LinkIndexStatus {
  const row = getSqlite()
    .prepare(
      `SELECT COUNT(*) AS total,
         COALESCE(SUM(pending = 1 AND too_large IS 0), 0) AS pending,
         COALESCE(SUM(pending = 1 AND too_large IS 0 AND attempts > 0), 0) AS failed,
         COALESCE(SUM(pending = 1 AND too_large IS 1), 0) AS tooLarge
       FROM (SELECT s.*, s.too_large_generation IS s.generation AS too_large
             FROM link_index_state s JOIN notes n ON n.id = s.source_id)`,
    )
    .get() as {
    total: number;
    pending: number;
    failed: number;
    tooLarge: number;
  };
  return {
    parserVersion: NOTE_LINK_PARSER_VERSION,
    formatVersion: LINK_INDEX_FORMAT_VERSION,
    revision,
    running: started,
    pausedUntil:
      busyUntil > Date.now() ? new Date(busyUntil).toISOString() : null,
    total: row.total,
    pending: row.pending,
    failed: row.failed,
    tooLarge: row.tooLarge,
  };
}

export interface NoteIndexStatus {
  /**
   * `current`: rows match the saved body. `failed`: waiting to retry.
   * `too_large`: this body exceeds the parse limits; previous rows stay and
   * indexing resumes after the next markdown change or a rebuild.
   */
  state: "current" | "pending" | "failed" | "too_large";
  indexedVersion: string | null;
  parserVersion: number | null;
  attempts: number;
  retryAt: string | null;
  error: string | null;
}

interface StateRow {
  pending: number;
  generation: number;
  too_large_generation: number | null;
  indexed_version: number | null;
  parser_version: number | null;
  attempts: number;
  retry_at: number | null;
  last_error: string | null;
}

function noteStatus(state: StateRow | undefined): NoteIndexStatus {
  if (!state)
    return {
      state: "pending",
      indexedVersion: null,
      parserVersion: null,
      attempts: 0,
      retryAt: null,
      error: null,
    };
  return {
    state: !state.pending
      ? "current"
      : state.too_large_generation === state.generation
        ? "too_large"
        : state.attempts > 0
          ? "failed"
          : "pending",
    indexedVersion: iso(state.indexed_version),
    parserVersion: state.parser_version,
    attempts: state.attempts,
    retryAt: iso(state.retry_at),
    error: state.pending ? state.last_error : null,
  };
}

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

export type TargetState = "active" | "trashed" | "missing";

export interface OccurrenceContext {
  before: string;
  text: string;
  after: string;
}

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
// An end index that never splits a surrogate pair: back off one code unit
// when the last kept unit starts a pair.
const keepPairs = (text: string, end: number) =>
  end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1))
    ? end - 1
    : end;
const collapse = (text: string) => text.replace(/\s+/g, " ");

/** A link-shaped range in the body and the text an excerpt shows for it. */
export interface ExcerptSpan {
  start: number;
  end: number;
  display: string;
}

// Renders raw[from, to) with every span fully inside replaced by its display
// text. A span cut by either edge is dropped, so partial link syntax and raw
// note IDs never reach an excerpt. `spans` is sorted and non-overlapping.
function renderWindow(
  markdown: string,
  from: number,
  to: number,
  spans: readonly ExcerptSpan[],
): string {
  // First span that ends after `from`.
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].end <= from) lo = mid + 1;
    else hi = mid;
  }
  let out = "";
  let pos = from;
  for (let i = lo; i < spans.length && spans[i].start < to; i++) {
    const span = spans[i];
    if (span.start > pos) out += markdown.slice(pos, span.start);
    if (span.start >= from && span.end <= to) out += span.display;
    pos = Math.max(pos, Math.min(span.end, to));
  }
  if (pos < to) out += markdown.slice(pos, to);
  return collapse(out);
}

/**
 * A short excerpt around one occurrence, limited to its line. Null when the
 * offsets don't fit the body. Work is bounded by the lookaround, even inside
 * a giant paragraph. Other link-shaped `spans` in the window render as their
 * display text. `text` replaces the occurrence's raw source, for example
 * with its label. Both are capped without splitting a character.
 */
export function occurrenceContext(
  markdown: string,
  start: number,
  end: number,
  options: { spans?: readonly ExcerptSpan[]; text?: string } = {},
): OccurrenceContext | null {
  if (start < 0 || end < start || end > markdown.length) return null;
  const spans = options.spans ?? [];
  // Render a bounded stretch of the line on each side, then keep about
  // CONTEXT_RADIUS displayed characters, so a neighbor's long destination
  // does not crowd out its label.
  let from = Math.max(0, start - CONTEXT_LOOKAROUND);
  const newlineBefore = markdown.slice(from, start).lastIndexOf("\n");
  if (newlineBefore >= 0) from += newlineBefore + 1;
  if (from > 0 && isLowSurrogate(markdown.charCodeAt(from))) from--;
  let to = Math.min(markdown.length, end + CONTEXT_LOOKAROUND);
  const newlineAfter = markdown.slice(end, to).indexOf("\n");
  if (newlineAfter >= 0) to = end + newlineAfter;
  if (to < markdown.length && isLowSurrogate(markdown.charCodeAt(to))) to++;

  let before = renderWindow(markdown, from, start, spans).trimStart();
  let clippedBefore = from > 0 && newlineBefore < 0;
  if (before.length > CONTEXT_RADIUS) {
    let cut = before.length - CONTEXT_RADIUS;
    // Start at a word boundary when one is near.
    const space = before.indexOf(" ", cut);
    if (before[cut - 1] !== " " && space >= 0 && space - cut <= 16)
      cut = space + 1;
    if (isLowSurrogate(before.charCodeAt(cut))) cut++;
    before = before.slice(cut).trimStart();
    clippedBefore = true;
  }
  let after = renderWindow(markdown, end, to, spans).trimEnd();
  let clippedAfter = to < markdown.length && newlineAfter < 0;
  if (after.length > CONTEXT_RADIUS) {
    let cut = CONTEXT_RADIUS;
    // End at a word boundary when one is near.
    const space = after.lastIndexOf(" ", cut);
    if (after[cut] !== " " && space > 0 && cut - space <= 16) cut = space;
    after = after.slice(0, keepPairs(after, cut)).trimEnd();
    clippedAfter = true;
  }
  let text =
    options.text !== undefined
      ? collapse(options.text)
      : collapse(
          markdown.slice(
            start,
            keepPairs(markdown, Math.min(end, start + 400)),
          ),
        );
  if (text.length > 160) text = text.slice(0, keepPairs(text, 159)) + "…";
  return {
    before: (clippedBefore ? "…" : "") + before,
    text,
    after: after + (clippedAfter ? "…" : ""),
  };
}

export interface OutgoingLink {
  ordinal: number;
  kind: "bound" | "unbound";
  label: string;
  start: number;
  end: number;
  targetId: string | null;
  target: {
    id: string;
    state: TargetState;
    title: string | null;
    updatedAt: string | null;
  } | null;
  context: OccurrenceContext | null;
}

export interface BacklinkGroup {
  sourceId: string;
  title: string;
  updatedAt: string;
  /** All occurrences from this source; `occurrences` may be capped. */
  count: number;
  /** The source changed since indexing; offsets may be outdated. */
  stale: boolean;
  occurrences: {
    ordinal: number;
    label: string;
    start: number;
    end: number;
    context: OccurrenceContext | null;
  }[];
}

export interface NoteLinks {
  noteId: string;
  updatedAt: string;
  index: NoteIndexStatus & { revision: number };
  outgoing: OutgoingLink[];
  /** One page of sources, newest first. */
  backlinks: BacklinkGroup[];
  /** Active sources linking here, across all pages. */
  backlinkCount: number;
  /** Occurrences from those sources, across all pages. */
  backlinkOccurrenceCount: number;
  backlinkOffset: number;
  backlinkNextOffset: number | null;
}

export const DEFAULT_BACKLINK_LIMIT = 200;
export const MAX_BACKLINK_LIMIT = 500;

interface LinkRow {
  source_id: string;
  ordinal: number;
  target_id: string | null;
  label: string;
  start_offset: number;
  end_offset: number;
  context_before: string | null;
  context_text: string | null;
  context_after: string | null;
}

// Excerpts are stored with the occurrence, from the same indexed body as
// its offsets, so reads never load source bodies.
function storedContext(row: LinkRow): OccurrenceContext | null {
  return row.context_text === null
    ? null
    : {
        before: row.context_before ?? "",
        text: row.context_text,
        after: row.context_after ?? "",
      };
}

function targetState(row: {
  t_exists: number;
  t_deleted: number | null;
  t_purge: number | null;
}): TargetState {
  if (!row.t_exists || row.t_purge) return "missing";
  return row.t_deleted ? "trashed" : "active";
}

/**
 * Outgoing occurrences, one page of backlinks grouped by source, and
 * indexing status for an active note. Null for a missing or trashed note:
 * links from trashed sources are hidden. Targets join the current notes, so
 * a rename, trash or restore shows up without reparsing. Work is bounded by
 * the page size and per-source occurrence cap, never by source body sizes.
 */
export function getNoteLinks(
  id: string,
  page: { backlinkLimit?: number; backlinkOffset?: number } = {},
): NoteLinks | null {
  const backlinkLimit = page.backlinkLimit ?? DEFAULT_BACKLINK_LIMIT;
  const backlinkOffset = page.backlinkOffset ?? 0;
  const db = getSqlite();
  const note = db
    .prepare("SELECT id, updated_at FROM notes WHERE id = ? AND deleted = 0")
    .get(id) as { id: string; updated_at: number } | undefined;
  if (!note) return null;
  const state = db
    .prepare("SELECT * FROM link_index_state WHERE source_id = ?")
    .get(id) as unknown as StateRow | undefined;
  const status = noteStatus(state);

  const outgoingRows = db
    .prepare(
      `SELECT l.*, t.id IS NOT NULL AS t_exists, t.title AS t_title, t.deleted AS t_deleted,
         t.purge_pending AS t_purge, t.updated_at AS t_updated
       FROM note_links l LEFT JOIN notes t ON t.id = l.target_id
       WHERE l.source_id = ? ORDER BY l.ordinal`,
    )
    .all(id) as unknown as (LinkRow & {
    t_exists: number;
    t_title: string | null;
    t_deleted: number | null;
    t_purge: number | null;
    t_updated: number | null;
  })[];
  const outgoing: OutgoingLink[] = outgoingRows.map((row) => {
    const targetStatus = row.target_id ? targetState(row) : null;
    return {
      ordinal: row.ordinal,
      kind: row.target_id ? "bound" : "unbound",
      label: row.label,
      start: row.start_offset,
      end: row.end_offset,
      targetId: row.target_id,
      target:
        row.target_id && targetStatus
          ? {
              id: row.target_id,
              state: targetStatus,
              title: targetStatus === "missing" ? null : row.t_title,
              updatedAt: targetStatus === "missing" ? null : iso(row.t_updated),
            }
          : null,
      context: storedContext(row),
    };
  });

  const activeBacklinks = `FROM note_links l JOIN notes s ON s.id = l.source_id
       WHERE l.target_id = ? AND s.deleted = 0 AND s.purge_pending = 0`;
  const totals = db
    .prepare(
      `SELECT COUNT(DISTINCT l.source_id) AS sources, COUNT(*) AS occurrences ${activeBacklinks}`,
    )
    .get(id) as { sources: number; occurrences: number };
  const sources = db
    .prepare(
      `SELECT l.source_id, s.title, s.updated_at, COUNT(*) AS count,
         COALESCE((SELECT pending FROM link_index_state WHERE source_id = l.source_id), 1) AS pending
       ${activeBacklinks}
       GROUP BY l.source_id ORDER BY s.updated_at DESC, s.id LIMIT ? OFFSET ?`,
    )
    .all(id, backlinkLimit, backlinkOffset) as unknown as {
    source_id: string;
    title: string;
    updated_at: number;
    count: number;
    pending: number;
  }[];
  const occurrenceRows = sources.length
    ? (db
        .prepare(
          `SELECT * FROM (
             SELECT l.*, ROW_NUMBER() OVER (PARTITION BY l.source_id ORDER BY l.ordinal) AS rn
             FROM note_links l
             WHERE l.target_id = ? AND l.source_id IN (SELECT value FROM json_each(?))
           ) WHERE rn <= ? ORDER BY source_id, ordinal`,
        )
        .all(
          id,
          JSON.stringify(sources.map((source) => source.source_id)),
          BACKLINK_OCCURRENCES_PER_SOURCE,
        ) as unknown as LinkRow[])
    : [];
  const bySource = new Map<string, BacklinkGroup["occurrences"]>();
  for (const row of occurrenceRows) {
    const list = bySource.get(row.source_id) ?? [];
    list.push({
      ordinal: row.ordinal,
      label: row.label,
      start: row.start_offset,
      end: row.end_offset,
      context: storedContext(row),
    });
    bySource.set(row.source_id, list);
  }
  const backlinks = sources.map((source): BacklinkGroup => ({
    sourceId: source.source_id,
    title: source.title,
    updatedAt: new Date(source.updated_at).toISOString(),
    count: source.count,
    stale: !!source.pending,
    occurrences: bySource.get(source.source_id) ?? [],
  }));

  return {
    noteId: id,
    updatedAt: new Date(note.updated_at).toISOString(),
    index: { ...status, revision },
    outgoing,
    backlinks,
    backlinkCount: totals.sources,
    backlinkOccurrenceCount: totals.occurrences,
    backlinkOffset,
    backlinkNextOffset:
      backlinkOffset + backlinks.length < totals.sources
        ? backlinkOffset + backlinks.length
        : null,
  };
}

export const UNRESOLVED_STATES = [
  "all",
  "unbound",
  "missing",
  "trashed",
  "malformed",
] as const;
export type UnresolvedState = (typeof UNRESOLVED_STATES)[number];
export type UnresolvedReason = Exclude<UnresolvedState, "all">;

export interface UnresolvedGroup {
  source: {
    id: string;
    title: string;
    /** Current version, for `expectedUpdatedAt` once offsets are verified. */
    updatedAt: string;
    /** Version whose body produced these offsets. */
    indexedVersion: string | null;
    /** Offsets may be outdated until indexing catches up. */
    stale: boolean;
  };
  count: number;
  /** In document order. */
  occurrences: {
    /** Position among the source's occurrences, or among its malformed ranges. */
    ordinal: number;
    kind: "bound" | "unbound" | "malformed";
    label: string;
    start: number;
    end: number;
    targetId: string | null;
    reason: UnresolvedReason;
    /** Why a `malformed` range does not bind, otherwise null. */
    malformedReason: MalformedNoteLinkReason | null;
    context: OccurrenceContext | null;
  }[];
}

export interface UnresolvedPage {
  items: UnresolvedGroup[];
  /** Matching sources across all pages. */
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
  index: LinkIndexStatus;
}

// Unbound references, bound references whose target is absent (purged,
// pending purge or not yet synced) or in Trash, and malformed internal
// destinations, from active sources only.
const UNRESOLVED_CTE = `
WITH flagged AS (
  SELECT l.source_id, l.ordinal, l.target_id, l.label, l.start_offset, l.end_offset,
    l.context_before, l.context_text, l.context_after, s.title AS source_title, s.updated_at AS source_updated,
    CASE WHEN l.target_id IS NULL THEN 'unbound'
         WHEN t.id IS NULL OR t.purge_pending = 1 THEN 'missing'
         WHEN t.deleted = 1 THEN 'trashed' END AS reason,
    NULL AS malformed_reason
  FROM note_links l
  JOIN notes s ON s.id = l.source_id AND s.deleted = 0 AND s.purge_pending = 0
  LEFT JOIN notes t ON t.id = l.target_id
  UNION ALL
  SELECT m.source_id, m.ordinal, NULL, m.label, m.start_offset, m.end_offset,
    m.context_before, m.context_text, m.context_after, s.title, s.updated_at,
    'malformed', m.reason
  FROM note_link_malformed m
  JOIN notes s ON s.id = m.source_id AND s.deleted = 0 AND s.purge_pending = 0
), matching AS (
  SELECT * FROM flagged WHERE reason IS NOT NULL AND (? = 'all' OR reason = ?)
)`;

export function listUnresolved(
  state: UnresolvedState,
  limit: number,
  offset: number,
): UnresolvedPage {
  const db = getSqlite();
  const { total } = db
    .prepare(
      `${UNRESOLVED_CTE} SELECT COUNT(DISTINCT source_id) AS total FROM matching`,
    )
    .get(state, state) as { total: number };
  const sources = db
    .prepare(
      `${UNRESOLVED_CTE}
       SELECT source_id, source_title, source_updated, COUNT(*) AS count
       FROM matching GROUP BY source_id
       ORDER BY source_updated DESC, source_id LIMIT ? OFFSET ?`,
    )
    .all(state, state, limit, offset) as unknown as {
    source_id: string;
    source_title: string;
    source_updated: number;
    count: number;
  }[];
  // One pass for the whole page rather than one per source.
  type UnresolvedRow = LinkRow & {
    reason: UnresolvedReason;
    malformed_reason: MalformedNoteLinkReason | null;
  };
  const bySource = new Map<string, UnresolvedRow[]>();
  if (sources.length) {
    const rows = db
      .prepare(
        `${UNRESOLVED_CTE} SELECT * FROM matching
         WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY source_id, start_offset`,
      )
      .all(
        state,
        state,
        JSON.stringify(sources.map((s) => s.source_id)),
      ) as unknown as UnresolvedRow[];
    for (const row of rows) {
      const list = bySource.get(row.source_id) ?? [];
      list.push(row);
      bySource.set(row.source_id, list);
    }
  }
  const stateOf = db.prepare(
    "SELECT * FROM link_index_state WHERE source_id = ?",
  );
  const items = sources.map((source): UnresolvedGroup => {
    const status = noteStatus(
      stateOf.get(source.source_id) as unknown as StateRow | undefined,
    );
    const stale = status.state !== "current";
    const rows = bySource.get(source.source_id) ?? [];
    return {
      source: {
        id: source.source_id,
        title: source.source_title,
        updatedAt: new Date(source.source_updated).toISOString(),
        indexedVersion: status.indexedVersion,
        stale,
      },
      count: source.count,
      occurrences: rows.map((row) => ({
        ordinal: row.ordinal,
        kind:
          row.reason === "malformed"
            ? "malformed"
            : row.target_id
              ? "bound"
              : "unbound",
        label: row.label,
        start: row.start_offset,
        end: row.end_offset,
        targetId: row.target_id,
        reason: row.reason,
        malformedReason: row.malformed_reason,
        context: storedContext(row),
      })),
    };
  });
  return {
    items,
    total,
    limit,
    offset,
    nextOffset: offset + items.length < total ? offset + items.length : null,
    index: getLinkIndexStatus(),
  };
}

/** Lowercase 24-hex note ID, or null. */
export function noteIdParam(value: unknown): string | null {
  return typeof value === "string" && isObjectIdHex(value)
    ? value.toLowerCase()
    : null;
}
