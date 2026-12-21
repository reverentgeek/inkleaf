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
  isObjectIdHex,
  mayContainNoteLinks,
  parseNoteLinks,
} from "@inkleaf/note-links";
import { getSqlite, LINK_INDEX_TRIGGERS } from "../db/sqlite.js";

export interface IndexedOccurrence {
  ordinal: number;
  targetId: string | null;
  label: string;
  start: number;
  end: number;
}

/** Parses one body. Rejects with a `LinkIndexError` code on failure. */
export type LinkParser = (markdown: string) => Promise<IndexedOccurrence[]>;

export type LinkIndexFailure =
  "timeout" | "parse-error" | "worker-exit" | "storage-error";

export class LinkIndexError extends Error {
  constructor(readonly code: LinkIndexFailure | "stopped") {
    super(`Link indexing ${code}`);
  }
}

// micromark is superlinear on giant paragraphs (about 13 s for a 1 MB
// paragraph), so parsing runs in a worker thread. A body that exceeds the
// timeout is retried later with backoff instead of starving the queue.
const PARSE_TIMEOUT_MS = 60_000;
// Thread startup and loading the parser, timed separately from parsing.
const STARTUP_TIMEOUT_MS = 15_000;
const BATCH_SIZE = 32;
// Main-thread work between yields when many bodies skip the parser.
const SLICE_MS = 12;
const POLL_MS = 1_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60 * 60_000;
const CONTEXT_RADIUS = 48;
const BACKLINK_OCCURRENCES_PER_SOURCE = 20;

/**
 * Version of what this service stores per occurrence beyond the parser's
 * output, such as excerpts. Bump it when that changes, so startup rebuilds
 * the index. Stored in link_index_state.format_version.
 */
export const LINK_INDEX_FORMAT_VERSION = 1;

export function retryDelay(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

// ---------------------------------------------------------------------------
// Parsing in a worker thread

// Plain CommonJS evaluated in the worker. It loads the compiled package, so
// it works the same under tsx, the test runner and the built backend. It
// reports readiness once the parser has loaded, so per-parse timeouts never
// include thread startup or module loading.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
import(workerData.parserUrl).then(
  ({ parseNoteLinks }) => {
    parentPort.on("message", ({ id, markdown }) => {
      try {
        const rows = parseNoteLinks(markdown).map((o) => [o.ordinal, o.targetId, o.label, o.start, o.end]);
        parentPort.postMessage({ id, rows });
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
type WorkerMessage =
  { ready: boolean } | { id: number; rows?: WorkerRow[]; failed?: boolean };
interface Waiter {
  resolve: (rows: IndexedOccurrence[]) => void;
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
  ) {}
  private current: WorkerHandle | null = null;
  private nextId = 0;
  private waiters = new Map<number, Waiter>();
  private busy = 0;
  private unavailable = false;

  async parse(markdown: string): Promise<IndexedOccurrence[]> {
    const handle = this.ensure();
    if (!handle) return parseInline(markdown);
    // Keep the process alive only while a parse is starting or in flight.
    this.busy++;
    handle.worker.ref();
    try {
      await handle.ready;
      if (this.current !== handle) throw new LinkIndexError("worker-exit");
      return await new Promise<IndexedOccurrence[]>((resolve, reject) => {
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
    if (this.current) this.fail(this.current, new LinkIndexError("stopped"));
  }

  private ensure(): WorkerHandle | null {
    if (this.current || this.unavailable) return this.current;
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        execArgv: [],
        workerData: { parserUrl: this.parserUrl },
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
      if (message.failed || !message.rows) {
        waiter.reject(new LinkIndexError("parse-error"));
        return;
      }
      waiter.resolve(
        message.rows.map(([ordinal, targetId, label, start, end]) => ({
          ordinal,
          targetId,
          label,
          start,
          end,
        })),
      );
    });
    // Late events from a replaced worker are ignored inside fail().
    worker.on("error", () =>
      this.fail(handle, new LinkIndexError("worker-exit")),
    );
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

function parseInline(markdown: string): IndexedOccurrence[] {
  try {
    return parseNoteLinks(markdown).map((o) => ({
      ordinal: o.ordinal,
      targetId: o.targetId,
      label: o.label,
      start: o.start,
      end: o.end,
    }));
  } catch {
    throw new LinkIndexError("parse-error");
  }
}

const parseWorker = new ParseWorker();
const workerParser: LinkParser = (markdown) => parseWorker.parse(markdown);
let parser: LinkParser = workerParser;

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
  updated_at: number;
  generation: number;
  indexed_hash: string | null;
  parser_version: number | null;
  format_version: number | null;
}

export type ProcessResult =
  "indexed" | "stale" | "failed" | "gone" | "stopped" | "busy";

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
      `SELECT n.markdown, n.updated_at, s.generation, s.indexed_hash, s.parser_version,
         s.format_version
       FROM link_index_state s JOIN notes n ON n.id = s.source_id
       WHERE s.source_id = ? AND s.pending = 1`,
    )
    .get(id) as unknown as CapturedSource | undefined;
  if (!source) return "gone";

  const hash = sha256(source.markdown);
  // null keeps the existing rows: they already describe this exact body.
  let occurrences: IndexedOccurrence[] | null;
  if (
    source.parser_version === NOTE_LINK_PARSER_VERSION &&
    source.format_version === LINK_INDEX_FORMAT_VERSION &&
    source.indexed_hash === hash
  ) {
    occurrences = null;
  } else if (!mayContainNoteLinks(source.markdown)) {
    occurrences = [];
  } else {
    try {
      occurrences = await parser(source.markdown);
    } catch (error) {
      const code = error instanceof LinkIndexError ? error.code : "parse-error";
      if (code === "stopped" || stopping) return "stopped";
      return recordFailure(id, source.generation, code) ? "failed" : "busy";
    }
  }

  try {
    const committed = commit(id, source, hash, occurrences);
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
  occurrences: IndexedOccurrence[] | null,
): boolean {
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
    if (occurrences) {
      db.prepare("DELETE FROM note_links WHERE source_id = ?").run(id);
      const insert = db.prepare(
        `INSERT INTO note_links (source_id, ordinal, target_id, label, start_offset, end_offset,
           context_before, context_text, context_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const o of occurrences) {
        // Excerpts come from the same body as the offsets.
        const context = occurrenceContext(source.markdown, o.start, o.end);
        insert.run(
          id,
          o.ordinal,
          o.targetId,
          o.label,
          o.start,
          o.end,
          context?.before ?? null,
          context?.text ?? null,
          context?.after ?? null,
        );
      }
    }
    db.prepare(
      `UPDATE link_index_state SET pending = 0, indexed_version = ?, indexed_hash = ?,
         parser_version = ?, format_version = ?, attempts = 0, retry_at = NULL,
         last_error = NULL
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
    db.exec("COMMIT");
    if (added + outdated + removedOrphans) revision++;
    return { missingTriggers, enqueued: added + outdated, removedOrphans };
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
  pending: number;
  failed: number;
}

export function getLinkIndexStatus(): LinkIndexStatus {
  const row = getSqlite()
    .prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(pending), 0) AS pending,
         COALESCE(SUM(pending = 1 AND attempts > 0), 0) AS failed
       FROM link_index_state s JOIN notes n ON n.id = s.source_id`,
    )
    .get() as { total: number; pending: number; failed: number };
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
  };
}

export interface NoteIndexStatus {
  /** `current`: rows match the saved body. `failed`: waiting to retry. */
  state: "current" | "pending" | "failed";
  indexedVersion: string | null;
  parserVersion: number | null;
  attempts: number;
  retryAt: string | null;
  error: string | null;
}

interface StateRow {
  pending: number;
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

/**
 * A short excerpt around one occurrence, limited to its line. Null when the
 * offsets don't fit the body. Work is bounded by the radius, even inside a
 * giant paragraph, and the token text is capped for long labels.
 */
export function occurrenceContext(
  markdown: string,
  start: number,
  end: number,
): OccurrenceContext | null {
  if (start < 0 || end < start || end > markdown.length) return null;
  let from = Math.max(0, start - CONTEXT_RADIUS);
  const newlineBefore = markdown.slice(from, start).lastIndexOf("\n");
  const atLineStart = newlineBefore >= 0;
  if (atLineStart) from += newlineBefore + 1;
  let to = Math.min(markdown.length, end + CONTEXT_RADIUS);
  const newlineAfter = markdown.slice(end, to).indexOf("\n");
  const atLineEnd = newlineAfter >= 0 || to === markdown.length;
  if (newlineAfter >= 0) to = end + newlineAfter;
  if (from > 0 && isLowSurrogate(markdown.charCodeAt(from))) from--;
  if (to < markdown.length && isLowSurrogate(markdown.charCodeAt(to))) to++;
  let text = collapse(
    markdown.slice(start, keepPairs(markdown, Math.min(end, start + 400))),
  );
  if (text.length > 160) text = text.slice(0, keepPairs(text, 159)) + "…";
  return {
    before:
      (from > 0 && !atLineStart ? "…" : "") +
      collapse(markdown.slice(from, start)).trimStart(),
    text,
    after: collapse(markdown.slice(end, to)).trimEnd() + (atLineEnd ? "" : "…"),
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
  occurrences: {
    ordinal: number;
    kind: "bound" | "unbound";
    label: string;
    start: number;
    end: number;
    targetId: string | null;
    reason: UnresolvedReason;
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

// Unbound references plus bound references whose target is absent (purged,
// pending purge or not yet synced) or in Trash, from active sources only.
const UNRESOLVED_CTE = `
WITH flagged AS (
  SELECT l.source_id, l.ordinal, l.target_id, l.label, l.start_offset, l.end_offset,
    l.context_before, l.context_text, l.context_after, s.title AS source_title, s.updated_at AS source_updated,
    CASE WHEN l.target_id IS NULL THEN 'unbound'
         WHEN t.id IS NULL OR t.purge_pending = 1 THEN 'missing'
         WHEN t.deleted = 1 THEN 'trashed' END AS reason
  FROM note_links l
  JOIN notes s ON s.id = l.source_id AND s.deleted = 0 AND s.purge_pending = 0
  LEFT JOIN notes t ON t.id = l.target_id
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
  const bySource = new Map<
    string,
    (LinkRow & { reason: UnresolvedReason })[]
  >();
  if (sources.length) {
    const rows = db
      .prepare(
        `${UNRESOLVED_CTE} SELECT * FROM matching
         WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY source_id, ordinal`,
      )
      .all(
        state,
        state,
        JSON.stringify(sources.map((s) => s.source_id)),
      ) as unknown as (LinkRow & { reason: UnresolvedReason })[];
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
        kind: row.target_id ? "bound" : "unbound",
        label: row.label,
        start: row.start_offset,
        end: row.end_offset,
        targetId: row.target_id,
        reason: row.reason,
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
