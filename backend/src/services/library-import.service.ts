// Library import: preview, staged upload and one atomic commit.
//
// The webview reads and verifies the ZIP, then asks for a preview with
// metadata only. Preview never writes. After the user confirms, the webview
// opens a job with its own operation ID and uploads the selected notes:
// small ones in JSON batches, large ones as 1 MiB binary chunks. Uploads go
// to TEMP tables on this process's SQLite connection, so a restart discards
// them with the connection. The commit verifies every body, rechecks the
// preview, builds the complete ID map, rewrites internal link destinations
// outside the write lock, then inserts every note and its receipt in one
// transaction. A receipt answers a retried commit after a lost reply.
//
// Never log note bodies, titles, archive paths or archive contents here.
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { ObjectId } from "mongodb";
import {
  LIBRARY_ARCHIVE_LIMITS,
  MAX_NOTE_METADATA_BYTES,
  importChunkCount,
  importChunkLength,
  importFingerprint,
  noteMetadataBytes,
  utf8DecodeExact,
  type ImportMapKind,
  type ImportMatchStatus,
  type LibraryImportJobEntry,
  type LibraryImportJobRequest,
  type LibraryImportNote,
  type LibraryImportNoteHeader,
  type LibraryImportPreviewNote,
  type LibraryImportPreviewResponse,
  type LibraryImportPreviewResult,
  type LibraryImportReceipt,
  type LibraryImportStatus,
} from "@inkleaf/library-archive";
import {
  applyRangeReplacements,
  PARSE_HEAP_MB,
  exceedsParseBound,
  exceedsParseMemory,
  mayContainBoundNoteLinks,
  normalizeTitle,
  type RangeReplacement,
} from "@inkleaf/note-links";
import { currentSqlite, getSqlite, parseTags } from "../db/sqlite.js";
import { requestSync } from "./sync.service.js";
import { requestLinkIndex } from "./links.service.js";

export const importSettings = {
  /** Release a job this long after its last request. */
  idleMs: 10 * 60_000,
  /** Release a job this long after creation, even while in use. */
  maxAgeMs: 2 * 60 * 60_000,
  /** Open jobs, for example from two windows. */
  maxJobs: 2,
  /** Per body, for the link rewrite in a child process. */
  parseTimeoutMs: 60_000,
  /** For that process to start and load the parser. */
  startTimeoutMs: 30_000,
  /**
   * Heap for that child. Set explicitly so the same archive imports on every
   * machine: Node's default depends on installed memory. The child reaches it
   * only while parsing a dense body, one body at a time per commit.
   */
  parseHeapMb: PARSE_HEAP_MB,
  now: () => Date.now(),
  /** Test hook: runs inside the commit transaction just before COMMIT. */
  beforeCommit: null as null | (() => void),
  /** Test hook: runs after the rewrite, just before BEGIN IMMEDIATE. */
  beforeTransaction: null as null | (() => void),
  /** Called once after each commit. Replaceable in tests. */
  requestSync: requestSync as () => void,
};

export class LibraryImportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const notFound = () =>
  new LibraryImportError(
    404,
    "IMPORT_NOT_FOUND",
    "This import expired, was cancelled or was interrupted by a restart. Nothing was imported. Start the import again.",
  );

interface ImportJob {
  id: string;
  db: DatabaseSync;
  hash: string;
  createdAt: number;
  lastUsedAt: number;
  exportedAt: number;
  receiptSeq: number;
  entries: Map<string, LibraryImportJobEntry>;
  /** Batch number to the hash of its contents. */
  batches: Map<number, string>;
  cancelled: boolean;
  committing: Promise<LibraryImportReceipt> | null;
  /** The commit's link parser, while it has one. */
  parser: TargetParser | null;
  /** A permanent failure. Every later commit returns it. */
  failed: LibraryImportError | null;
}

const jobs = new Map<string, ImportJob>();
let sweeper: ReturnType<typeof setInterval> | undefined;

// --- Staging -------------------------------------------------------------------

const staged = new WeakSet<DatabaseSync>();

// TEMP tables live with the connection: closing it or restarting the backend
// discards every staged body. Writes to them never lock the main database.
function ensureStaging(db: DatabaseSync): void {
  if (staged.has(db)) return;
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS library_import_staged (
      job_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      title TEXT NOT NULL,
      tags TEXT NOT NULL,
      notebook_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      archive_updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      header_hash TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      markdown TEXT,
      final_markdown TEXT,
      local_id TEXT,
      PRIMARY KEY (job_id, source_id)
    );
    CREATE TEMP TABLE IF NOT EXISTS library_import_chunks (
      job_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      data BLOB NOT NULL,
      PRIMARY KEY (job_id, source_id, idx)
    );
  `);
  staged.add(db);
}

/** A commit in progress notices this before its transaction. */
function cancel(job: ImportJob): void {
  job.cancelled = true;
  job.parser?.close();
}

/** Ends every import's link parser before the server exits. */
export function stopImportParsers(): void {
  for (const job of jobs.values()) cancel(job);
}

function release(job: ImportJob): void {
  jobs.delete(job.id);
  cancel(job);
  try {
    job.db.prepare("DELETE FROM temp.library_import_staged WHERE job_id = ?").run(job.id);
    job.db.prepare("DELETE FROM temp.library_import_chunks WHERE job_id = ?").run(job.id);
  } catch {
    // The connection closed, which already discarded its TEMP tables.
  }
  if (!jobs.size && sweeper) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

function expiresAt(job: ImportJob): number {
  return Math.min(
    job.lastUsedAt + importSettings.idleMs,
    job.createdAt + importSettings.maxAgeMs,
  );
}

/** Release expired jobs and jobs whose SQLite connection was replaced. */
export function sweepImportJobs(): void {
  const now = importSettings.now();
  const db = currentSqlite();
  for (const job of [...jobs.values()]) {
    if (job.db !== db) release(job);
    else if (now >= expiresAt(job)) job.committing ? cancel(job) : release(job);
  }
}

/** Open jobs, for tests and diagnostics. */
export function activeImportJobs(): number {
  return jobs.size;
}

/** Staged rows and chunks across jobs, for tests. */
export function stagedImportRows(): number {
  const db = currentSqlite();
  if (!db || !staged.has(db)) return 0;
  const row = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM temp.library_import_staged)
            + (SELECT COUNT(*) FROM temp.library_import_chunks) AS n`,
    )
    .get() as { n: number };
  return row.n;
}

function openJob(id: string): ImportJob {
  sweepImportJobs();
  const job = jobs.get(id);
  if (!job || job.cancelled) throw notFound();
  job.lastUsedAt = importSettings.now();
  return job;
}

function uploading(job: ImportJob): void {
  if (job.failed) throw job.failed;
  if (job.committing)
    throw new LibraryImportError(
      409,
      "IMPORT_COMMITTING",
      "This import is already being saved.",
    );
}

const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();

// --- Classification ------------------------------------------------------------

interface Classified {
  status: ImportMatchStatus;
  match: "same-id" | "receipt" | null;
  local: { id: string; title: string; updatedAt: number; trashed: boolean } | null;
  /** For an exact receipt match, the import that wrote the local note. */
  importId: string | null;
  /** Version of the local note with the archive's own ID, if any. */
  sameIdVersion: number | null;
}

interface ClassifyItem {
  id: string;
  fingerprint: string;
  bytes: number;
}

const idList = (ids: Iterable<string>) => JSON.stringify([...ids]);

/**
 * Compare archived notes with this library. In order:
 *
 * 1. A local note with the same ID and fingerprint is exact.
 * 2. A copy an earlier import wrote from this fingerprint, unchanged since
 *    (same version), is exact, even when the same-ID note differs. Of
 *    several, the newest copy counts.
 * 3. Otherwise a same-ID note, or the newest copy, is divergent.
 *
 * Only `imported` entries matter for copies. A `reused` entry names a note
 * that one of them wrote, or the same-ID note, and its receipt's ID map
 * doesn't describe that note's links. Purged notes and pending purges count
 * as absent. Reads only.
 */
async function classify(
  db: DatabaseSync,
  items: ClassifyItem[],
): Promise<Map<string, Classified>> {
  const result = new Map<string, Classified>();
  const byId = new Map(items.map((item) => [item.id, item]));
  const sameId = db
    .prepare(
      `SELECT id, title, tags, notebook_id, created_at, updated_at, deleted, purge_pending,
              length(CAST(markdown AS BLOB)) AS body_bytes
       FROM notes WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(idList(byId.keys())) as unknown as Array<{
    id: string;
    title: string;
    tags: string;
    notebook_id: string;
    created_at: number;
    updated_at: number;
    deleted: number;
    purge_pending: number;
    body_bytes: number;
  }>;
  const body = db.prepare("SELECT markdown FROM notes WHERE id = ?");
  for (const row of sameId) {
    if (row.purge_pending) continue;
    const item = byId.get(row.id)!;
    let exact = false;
    if (Number(row.body_bytes) === item.bytes) {
      const markdown = String((body.get(row.id) as { markdown: string }).markdown);
      const local = await importFingerprint({
        id: row.id,
        sha256: sha256(markdown),
        title: String(row.title),
        tags: parseTags(row.tags),
        notebookId: row.notebook_id ? String(row.notebook_id) : "default",
        createdAt: iso(row.created_at),
        deletedAt: row.deleted ? "trashed" : null,
      });
      exact = local === item.fingerprint;
    }
    result.set(row.id, {
      status: exact ? "exact" : "divergent",
      match: "same-id",
      local: {
        id: row.id,
        title: String(row.title),
        updatedAt: row.updated_at,
        trashed: row.deleted === 1,
      },
      importId: null,
      sameIdVersion: row.updated_at,
    });
  }
  const rest = items.filter((item) => result.get(item.id)?.status !== "exact");
  if (rest.length) {
    const rows = db
      .prepare(
        `SELECT e.source_id, e.local_id, e.fingerprint, e.applied_version, e.import_id,
                n.title, n.updated_at, n.deleted, n.purge_pending
         FROM library_import_entries e
         JOIN library_import_receipts r ON r.import_id = e.import_id
         JOIN notes n ON n.id = e.local_id
         WHERE e.kind = 'imported' AND n.purge_pending = 0
           AND e.source_id IN (SELECT value FROM json_each(?))
         ORDER BY r.seq DESC`,
      )
      .all(idList(rest.map((item) => item.id))) as unknown as Array<{
      source_id: string;
      local_id: string;
      fingerprint: string;
      applied_version: number;
      import_id: string;
      title: string;
      updated_at: number;
      deleted: number;
    }>;
    const bySource = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = bySource.get(row.source_id) ?? [];
      list.push(row);
      bySource.set(row.source_id, list);
    }
    for (const item of rest) {
      const candidates = bySource.get(item.id);
      if (!candidates?.length) continue;
      const exact = candidates.find(
        (c) => c.fingerprint === item.fingerprint && c.updated_at === c.applied_version,
      );
      const sameId = result.get(item.id);
      if (sameId && !exact) continue;
      const chosen = exact ?? candidates[0];
      result.set(item.id, {
        status: exact ? "exact" : "divergent",
        match: "receipt",
        local: {
          id: chosen.local_id,
          title: String(chosen.title),
          updatedAt: chosen.updated_at,
          trashed: chosen.deleted === 1,
        },
        importId: exact ? chosen.import_id : null,
        sameIdVersion: sameId?.sameIdVersion ?? null,
      });
    }
  }
  for (const item of items)
    if (!result.has(item.id))
      result.set(item.id, {
        status: "new",
        match: null,
        local: null,
        importId: null,
        sameIdVersion: null,
      });
  return result;
}

function receiptSeq(db: DatabaseSync): number {
  return Number(
    (
      db
        .prepare("SELECT IFNULL(MAX(seq), 0) AS seq FROM library_import_receipts")
        .get() as { seq: number }
    ).seq,
  );
}

/**
 * Placeholders recorded by earlier imports for these targets, newest first,
 * that never became notes. Reusing one keeps every reference to a missing
 * note on a single repairable ID. The library_import_retire trigger retires
 * a placeholder once any note takes its ID: after a purge, that ID may still
 * be deleted on Atlas and other devices. One retired entry counts for all:
 * an older build may record the same ID again as open.
 */
function previousPlaceholders(db: DatabaseSync, targets: Iterable<string>): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT e.source_id, e.local_id FROM library_import_entries e
       JOIN library_import_receipts r ON r.import_id = e.import_id
       WHERE e.kind = 'placeholder'
         AND NOT EXISTS (SELECT 1 FROM library_import_entries x
                         WHERE x.local_id = e.local_id AND x.kind = 'placeholder' AND x.retired = 1)
         AND e.source_id IN (SELECT value FROM json_each(?))
       ORDER BY r.seq DESC`,
    )
    .all(idList(targets)) as unknown as Array<{ source_id: string; local_id: string }>;
  const map = new Map<string, string>();
  for (const row of rows) if (!map.has(row.source_id)) map.set(row.source_id, row.local_id);
  return map;
}

/**
 * Compare a batch of archived notes with this library. Metadata only, and no
 * writes: no note, revision, FTS, link index, sync or provider changes.
 */
export async function previewImport(
  notes: LibraryImportPreviewNote[],
): Promise<LibraryImportPreviewResponse> {
  const db = getSqlite();
  const seq = receiptSeq(db);
  const fingerprints = await Promise.all(notes.map((n) => importFingerprint(n)));
  const classified = await classify(
    db,
    notes.map((n, i) => ({ id: n.id, fingerprint: fingerprints[i], bytes: n.bytes })),
  );
  // Same-title warnings compare normalized titles across this library.
  const titles = new Map<string, number>();
  for (const row of db
    .prepare("SELECT title FROM notes WHERE purge_pending = 0")
    .iterate() as Iterable<{ title: string }>) {
    const key = normalizeTitle(String(row.title));
    titles.set(key, (titles.get(key) ?? 0) + 1);
  }
  const previous = db.prepare(
    `SELECT source_id, local_id FROM library_import_entries
     WHERE import_id = ? AND source_id IN (SELECT value FROM json_each(?))`,
  );
  // New notes fill placeholders that earlier imports left for them.
  const filled = previousPlaceholders(
    db,
    notes.filter((n) => classified.get(n.id)!.status === "new").map((n) => n.id),
  );
  const results: LibraryImportPreviewResult[] = notes.map((note, i) => {
    const c = classified.get(note.id)!;
    const key = normalizeTitle(note.title);
    const self = c.local && normalizeTitle(c.local.title) === key ? 1 : 0;
    let previousTargets: Record<string, string> | null = null;
    if (c.importId && note.targets.length)
      previousTargets = Object.fromEntries(
        (
          previous.all(c.importId, idList(note.targets)) as unknown as Array<{
            source_id: string;
            local_id: string;
          }>
        ).map((r) => [r.source_id, r.local_id]),
      );
    else if (c.importId) previousTargets = {};
    return {
      id: note.id,
      fingerprint: fingerprints[i],
      status: c.status,
      match: c.match,
      local: c.local && { ...c.local, updatedAt: iso(c.local.updatedAt) },
      previousTargets,
      missingTargets: [],
      placeholder: filled.get(note.id) ?? null,
      sameTitle: Math.max(0, (titles.get(key) ?? 0) - self),
    };
  });
  // Where the links of notes that can be reused lead now. A same-ID match
  // has the archive's own IDs.
  const stored = results.flatMap((result, i) =>
    result.status === "exact"
      ? notes[i].targets.map((target) => ({
          result,
          target,
          id: result.previousTargets ? result.previousTargets[target] : target,
        }))
      : [],
  );
  const here = new Set(
    (
      db
        .prepare(
          "SELECT id FROM notes WHERE purge_pending = 0 AND id IN (SELECT value FROM json_each(?))",
        )
        .all(idList(new Set(stored.flatMap(({ id }) => id ?? [])))) as unknown as Array<{ id: string }>
    ).map((r) => r.id),
  );
  for (const { result, target, id } of stored)
    if (id && !here.has(id)) result.missingTargets.push(target);
  const targets = new Set(notes.flatMap((n) => n.targets));
  return {
    notes: results,
    placeholders: Object.fromEntries(previousPlaceholders(db, targets)),
    receiptSeq: seq,
  };
}

// --- Jobs ------------------------------------------------------------------------

function jobHash(request: LibraryImportJobRequest): string {
  return sha256(
    JSON.stringify([
      request.id,
      request.exportedAt,
      request.receiptSeq,
      request.entries.map((e) => [
        e.id,
        e.action,
        e.fingerprint,
        e.bytes,
        e.upload,
        e.observed.status,
        e.observed.localId,
        e.observed.localUpdatedAt,
        e.observed.placeholder,
      ]),
    ]),
  );
}

interface ReceiptRow {
  import_id: string;
  request_hash: string;
  exported_at: number;
  committed_at: number;
  counts: string;
}

function readReceipt(db: DatabaseSync, id: string): LibraryImportReceipt | null {
  const row = db
    .prepare("SELECT * FROM library_import_receipts WHERE import_id = ?")
    .get(id) as unknown as ReceiptRow | undefined;
  if (!row) return null;
  const entries = db
    .prepare("SELECT source_id, local_id, kind FROM library_import_entries WHERE import_id = ?")
    .all(id) as unknown as Array<{ source_id: string; local_id: string; kind: ImportMapKind }>;
  return {
    id,
    state: "committed",
    committedAt: iso(row.committed_at),
    exportedAt: iso(row.exported_at),
    counts: JSON.parse(row.counts),
    idMap: Object.fromEntries(
      entries.map((e) => [e.source_id, { localId: e.local_id, kind: e.kind }]),
    ),
    replayed: true,
  };
}

function receiptHash(db: DatabaseSync, id: string): string | null {
  const row = db
    .prepare("SELECT request_hash FROM library_import_receipts WHERE import_id = ?")
    .get(id) as { request_hash: string } | undefined;
  return row?.request_hash ?? null;
}

/**
 * Open a job after the user confirmed. The same request with the same ID
 * returns the existing job, or the receipt once committed. A different
 * request under that ID is a 409. Writes only TEMP staging tables.
 */
export function createImportJob(request: LibraryImportJobRequest): LibraryImportStatus {
  const db = getSqlite();
  const hash = jobHash(request);
  const committed = receiptHash(db, request.id);
  if (committed !== null) {
    if (committed !== hash) throw idConflict();
    return { ...statusOf(null, request.id), state: "committed", receipt: readReceipt(db, request.id) };
  }
  sweepImportJobs();
  const existing = jobs.get(request.id);
  if (existing) {
    if (existing.hash !== hash) throw idConflict();
    existing.lastUsedAt = importSettings.now();
    return statusOf(existing, existing.id);
  }
  if (jobs.size >= importSettings.maxJobs)
    throw new LibraryImportError(
      429,
      "IMPORT_BUSY",
      "Another library import is still running. Finish or cancel it first.",
    );
  const entries = new Map<string, LibraryImportJobEntry>();
  let bytes = 0;
  for (const entry of request.entries) {
    if (entries.has(entry.id))
      throw new LibraryImportError(400, "INVALID_REQUEST", "A note appears twice in this import.");
    entries.set(entry.id, entry);
    if (entry.action === "import") bytes += entry.bytes;
  }
  if (bytes > LIBRARY_ARCHIVE_LIMITS.maxBodyBytes)
    throw new LibraryImportError(
      413,
      "IMPORT_TOO_LARGE",
      "This import is larger than one archive supports.",
    );
  ensureStaging(db);
  const now = importSettings.now();
  const job: ImportJob = {
    id: request.id,
    db,
    hash,
    createdAt: now,
    lastUsedAt: now,
    exportedAt: Date.parse(request.exportedAt),
    receiptSeq: request.receiptSeq,
    entries,
    batches: new Map(),
    cancelled: false,
    committing: null,
    parser: null,
    failed: null,
  };
  jobs.set(job.id, job);
  sweeper ??= setInterval(sweepImportJobs, 30_000);
  sweeper.unref?.();
  return statusOf(job, job.id);
}

const idConflict = () =>
  new LibraryImportError(
    409,
    "IMPORT_ID_CONFLICT",
    "This import ID was already used for a different import.",
  );

function missingParts(job: ImportJob): LibraryImportStatus["missing"] {
  const rows = job.db
    .prepare(
      "SELECT source_id, markdown IS NOT NULL AS assembled FROM temp.library_import_staged WHERE job_id = ?",
    )
    .all(job.id) as unknown as Array<{ source_id: string; assembled: number }>;
  const present = new Map(rows.map((r) => [r.source_id, r.assembled === 1]));
  const chunkRows = job.db
    .prepare("SELECT source_id, idx FROM temp.library_import_chunks WHERE job_id = ?")
    .all(job.id) as unknown as Array<{ source_id: string; idx: number }>;
  const chunks = new Map<string, Set<number>>();
  for (const r of chunkRows) {
    const set = chunks.get(r.source_id) ?? new Set<number>();
    set.add(r.idx);
    chunks.set(r.source_id, set);
  }
  const missing: LibraryImportStatus["missing"] = { notes: [], chunks: [] };
  for (const entry of job.entries.values()) {
    if (entry.action !== "import") continue;
    if (!present.has(entry.id)) missing.notes.push(entry.id);
    if (entry.upload !== "chunks" || present.get(entry.id)) continue;
    const have = chunks.get(entry.id) ?? new Set<number>();
    const indexes: number[] = [];
    for (let i = 0; i < importChunkCount(entry.bytes); i++) if (!have.has(i)) indexes.push(i);
    if (indexes.length) missing.chunks.push({ id: entry.id, indexes });
  }
  return missing;
}

function statusOf(job: ImportJob | null, id: string): LibraryImportStatus {
  return {
    id,
    state: job?.committing ? "committing" : "uploading",
    expiresAt: job ? iso(expiresAt(job)) : null,
    missing: job ? missingParts(job) : { notes: [], chunks: [] },
    receipt: null,
  };
}

/** Where a job stands: uploading, committing or committed (with its receipt). */
export function importStatus(id: string): LibraryImportStatus {
  const db = getSqlite();
  const receipt = readReceipt(db, id);
  if (receipt) return { ...statusOf(null, id), state: "committed", receipt };
  return statusOf(openJob(id), id);
}

/** Cancel uncommitted work. Never touches notes. Idempotent. */
export function cancelImport(id: string): void {
  const job = jobs.get(id);
  if (!job) return;
  if (job.committing) cancel(job);
  else release(job);
}

// --- Uploads ---------------------------------------------------------------------

function importEntry(job: ImportJob, id: string, upload: "batch" | "chunks") {
  const entry = job.entries.get(id);
  if (!entry || entry.action !== "import" || entry.upload !== upload)
    throw new LibraryImportError(
      400,
      "INVALID_REQUEST",
      upload === "batch"
        ? "A note in this batch isn’t part of the import, or must be sent in chunks."
        : "This note isn’t part of the import, or must be sent in a batch.",
      { noteId: id },
    );
  return entry;
}

async function checkHeader(
  entry: LibraryImportJobEntry,
  header: LibraryImportNoteHeader,
): Promise<void> {
  const corrupt = (message: string) =>
    new LibraryImportError(422, "IMPORT_CORRUPT", message, { noteId: header.id });
  if (header.bytes !== entry.bytes)
    throw corrupt("This note’s size doesn’t match the import.");
  if (noteMetadataBytes(header) > MAX_NOTE_METADATA_BYTES)
    throw corrupt("This note’s title and tags are too long to import.");
  if ((await importFingerprint(header)) !== entry.fingerprint)
    throw corrupt("This note’s contents don’t match what was previewed.");
}

function headerHash(header: LibraryImportNoteHeader): string {
  return sha256(
    JSON.stringify([
      header.id,
      header.title,
      header.tags,
      header.notebookId,
      header.createdAt,
      header.updatedAt,
      header.deletedAt,
      header.bytes,
      header.sha256,
    ]),
  );
}

const STAGE_SQL = `INSERT INTO temp.library_import_staged
  (job_id, source_id, title, tags, notebook_id, created_at, archive_updated_at, deleted_at,
   bytes, sha256, header_hash, fingerprint, markdown)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (job_id, source_id) DO NOTHING`;

/**
 * Insert a staged row unless one exists. Returns true when this call
 * inserted it, or a row with the same header (and so the same SHA-256) was
 * already staged, for example by an identical concurrent retry. Returns
 * false when different details were staged for the note.
 */
function stageRow(
  job: ImportJob,
  header: LibraryImportNoteHeader,
  hash: string,
  markdown: string | null,
): boolean {
  const fingerprint = job.entries.get(header.id)!.fingerprint;
  const result = job.db
    .prepare(STAGE_SQL)
    .run(
      job.id,
      header.id,
      header.title,
      JSON.stringify(header.tags),
      header.notebookId,
      Date.parse(header.createdAt),
      Date.parse(header.updatedAt),
      header.deletedAt === null ? null : Date.parse(header.deletedAt),
      header.bytes,
      header.sha256,
      hash,
      fingerprint,
      markdown,
    );
  return Number(result.changes) === 1 || existingHeader(job, header.id) === hash;
}

function existingHeader(job: ImportJob, id: string): string | null {
  const row = job.db
    .prepare("SELECT header_hash FROM temp.library_import_staged WHERE job_id = ? AND source_id = ?")
    .get(job.id, id) as { header_hash: string } | undefined;
  return row?.header_hash ?? null;
}

/**
 * Stage a JSON batch. Each note's bytes and SHA-256 are checked against its
 * body, and its fingerprint against the job. Repeating a batch with the same
 * contents succeeds without changes. Different contents under the same
 * number, or a note already staged elsewhere, is a 409.
 */
export async function stageBatch(
  id: string,
  number: number,
  notes: LibraryImportNote[],
): Promise<{ staged: number }> {
  const job = openJob(id);
  uploading(job);
  const hash = sha256(JSON.stringify(notes.map((n) => [headerHash(n), n.sha256])));
  const conflict = (message: string, noteId?: string) =>
    new LibraryImportError(409, "IMPORT_BATCH_CONFLICT", message, noteId ? { noteId } : {});
  // Identical repeats succeed. Checked again after the awaits below, since a
  // concurrent retry may finish first.
  const repeated = () => {
    const previous = job.batches.get(number);
    if (previous === undefined) return false;
    if (previous !== hash) throw conflict("This batch number was already used for different notes.");
    return true;
  };
  if (repeated()) return { staged: notes.length };
  const seen = new Set<string>();
  for (const note of notes) {
    const entry = importEntry(job, note.id, "batch");
    if (seen.has(note.id)) throw conflict("A note appears twice in this batch.", note.id);
    seen.add(note.id);
    await checkHeader(entry, note);
    const bytes = Buffer.from(note.markdown, "utf8");
    if (bytes.length !== note.bytes || sha256(bytes) !== note.sha256)
      throw new LibraryImportError(
        422,
        "IMPORT_CORRUPT",
        "A note’s text doesn’t match its size and SHA-256.",
        { noteId: note.id },
      );
  }
  // From here to the end nothing awaits, so no other request interleaves.
  if (job.cancelled || job.committing) throw notFound();
  if (repeated()) return { staged: notes.length };
  // A note already staged with the same header and digest counts as staged;
  // different details for it are a conflict.
  for (const note of notes) {
    const existing = existingHeader(job, note.id);
    if (existing !== null && existing !== headerHash(note))
      throw conflict("A note in this batch was already uploaded with different contents.", note.id);
  }
  job.db.exec("BEGIN");
  try {
    for (const note of notes)
      if (!stageRow(job, note, headerHash(note), note.markdown))
        throw conflict("A note in this batch was already uploaded with different contents.", note.id);
    job.db.exec("COMMIT");
  } catch (error) {
    job.db.exec("ROLLBACK");
    throw error;
  }
  job.batches.set(number, hash);
  return { staged: notes.length };
}

/** Metadata for a chunked note. Identical repeats succeed; different ones are a 409. */
export async function stageNoteHeader(
  id: string,
  header: LibraryImportNoteHeader,
): Promise<void> {
  const job = openJob(id);
  uploading(job);
  const entry = importEntry(job, header.id, "chunks");
  await checkHeader(entry, header);
  // Synchronous from here: insert if absent, then compare.
  if (job.cancelled || job.committing) throw notFound();
  if (!stageRow(job, header, headerHash(header), null))
    throw new LibraryImportError(
      409,
      "IMPORT_NOTE_CONFLICT",
      "Different details were already uploaded for this note.",
      { noteId: header.id },
    );
}

/**
 * One binary chunk of a large note. Chunk `index` must be exactly
 * `importChunkLength(bytes, index)` long. Repeating identical bytes
 * succeeds; different bytes for a stored chunk are a 409. Bodies are
 * verified as a whole at commit.
 */
export function stageChunk(id: string, noteId: string, index: number, data: Buffer): void {
  const job = openJob(id);
  uploading(job);
  const entry = importEntry(job, noteId, "chunks");
  const expected = importChunkLength(entry.bytes, index);
  if (expected < 0)
    throw new LibraryImportError(400, "INVALID_REQUEST", "This chunk number is out of range.", {
      noteId,
    });
  if (data.length !== expected)
    throw new LibraryImportError(
      400,
      "INVALID_REQUEST",
      `Chunk ${index} must be ${expected} bytes.`,
      { noteId },
    );
  const digest = sha256(data);
  // Insert if absent, then compare: an identical repeat succeeds and
  // different bytes for a stored chunk are a conflict.
  job.db
    .prepare(
      `INSERT INTO temp.library_import_chunks (job_id, source_id, idx, sha256, data)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (job_id, source_id, idx) DO NOTHING`,
    )
    .run(job.id, noteId, index, digest, data);
  const stored = job.db
    .prepare(
      "SELECT sha256 FROM temp.library_import_chunks WHERE job_id = ? AND source_id = ? AND idx = ?",
    )
    .get(job.id, noteId, index) as { sha256: string };
  if (stored.sha256 !== digest)
    throw new LibraryImportError(
      409,
      "IMPORT_CHUNK_CONFLICT",
      "Different bytes were already uploaded for this chunk.",
      { noteId, index },
    );
}

// --- Link rewriting in a child process ----------------------------------------------

// ES module evaluated in the child. It returns the ID ranges of bound links
// only. micromark is superlinear on giant paragraphs and needs several KB of
// heap per block, so the parse runs outside this process with a time limit
// and a fixed heap. A worker thread here isn't enough: V8 can abort the whole
// process when a worker runs out of memory, despite its resourceLimits.
//
// The child parses in a worker thread of its own, so its main thread can
// still exit when the server goes away mid-parse. --max-old-space-size also
// sets that worker's heap, and overrides resourceLimits.
const TARGET_CHILD = `
import { Worker } from "node:worker_threads";
process.on("disconnect", () => process.exit());
const worker = new Worker(\`
  const { parentPort, workerData } = require("node:worker_threads");
  import(workerData).then(({ scanNoteLinks }) => {
    parentPort.on("message", ({ id, markdown }) => {
      try {
        const targets = [];
        for (const o of scanNoteLinks(markdown).occurrences)
          if (o.kind === "bound" && o.targetId) targets.push([o.targetId, o.targetStart, o.targetEnd]);
        parentPort.postMessage({ id, targets });
      } catch {
        parentPort.postMessage({ id, failed: true });
      }
    });
    parentPort.postMessage({ ready: true });
  });
\`, { eval: true, execArgv: [], workerData: process.argv[1] });
worker.on("message", (message) => process.send(message));
worker.on("error", () => process.exit(1));
worker.on("exit", () => process.exit(1));
process.on("message", (message) => worker.postMessage(message));
`;

type TargetRange = [string, number, number];
type TargetMessage = { ready?: true; id?: number; targets?: TargetRange[]; failed?: true };

/** The parser never loaded, which says nothing about the note. */
class ParserUnavailable extends Error {}

/**
 * Bound link ranges, parsed in one child process per commit. A parse that
 * runs past the timeout or out of memory ends the child; the next parse
 * starts a new one.
 */
class TargetParser {
  private child: ChildProcess | null = null;
  private ready: Promise<boolean> | null = null;
  private nextId = 0;

  constructor(
    private readonly timeoutMs: number,
    private readonly heapMb: number,
    private readonly startTimeoutMs: number,
  ) {}

  private start(): Promise<boolean> {
    if (this.ready) return this.ready;
    const child = spawn(
      process.execPath,
      [
        `--max-old-space-size=${this.heapMb}`,
        "--input-type=module",
        "--eval",
        TARGET_CHILD,
        import.meta.resolve("@inkleaf/note-links"),
      ],
      {
        // No credentials or NODE_OPTIONS. Windows can't start without SystemRoot.
        env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
      },
    );
    this.child = child;
    this.ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(resolve, this.startTimeoutMs, false);
      const settle = (ready: boolean) => {
        clearTimeout(timer);
        resolve(ready);
      };
      child.once("message", (message: TargetMessage) => settle(message.ready === true));
      child.on("error", () => settle(false));
      child.once("exit", () => settle(false));
    });
    return this.ready;
  }

  async parse(markdown: string): Promise<TargetRange[]> {
    const ready = await this.start();
    const child = this.child;
    if (!ready || !child) {
      this.close();
      throw new ParserUnavailable("parser-unavailable");
    }
    const id = ++this.nextId;
    return new Promise<TargetRange[]>((resolve, reject) => {
      const finish = (error: Error | null, targets?: TargetRange[]) => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        if (error) {
          // A stuck or failed child is replaced for the next body.
          this.close();
          reject(error);
        } else resolve(targets!);
      };
      const onMessage = (message: TargetMessage) => {
        if (message.id !== id) return;
        if (message.failed || !message.targets) finish(new Error("parse-error"));
        else finish(null, message.targets);
      };
      const onExit = () => finish(new Error("parser-exit"));
      const timer = setTimeout(() => finish(new Error("timeout")), this.timeoutMs);
      child.on("message", onMessage);
      child.once("exit", onExit);
      // A child that already exited reports it here or through "exit".
      child.send({ id, markdown }, (error) => {
        if (error) finish(error);
      });
    });
  }

  close(): void {
    this.child?.kill("SIGKILL");
    this.child = null;
    this.ready = null;
  }
}

// --- Commit ------------------------------------------------------------------------

/**
 * Verify, map, rewrite and insert. Retrying a commit is always safe: a
 * committed job returns its receipt (`replayed: true`) without writing, and
 * a commit already running returns the same result.
 */
export async function commitImport(id: string): Promise<LibraryImportReceipt> {
  const db = getSqlite();
  const receipt = readReceipt(db, id);
  if (receipt) return receipt;
  const job = openJob(id);
  if (job.failed) throw job.failed;
  if (!job.committing) {
    // Every reply, including the first, carries the same explained error.
    const run = runCommit(job).catch((error: unknown) => {
      if (error instanceof LibraryImportError) throw error;
      logFailure("commit failed", error);
      throw new LibraryImportError(
        500,
        "IMPORT_FAILED",
        "The import couldn’t be saved, so nothing was imported. Try again. If it keeps happening, restart Inkleaf and its local server.",
      );
    });
    job.committing = run;
    run.then(
      () => {},
      (error: LibraryImportError) => {
        // Missing uploads can still arrive; other failures are final.
        if (job.committing === run) job.committing = null;
        if (error.code !== "IMPORT_INCOMPLETE") job.failed = error;
        if (job.cancelled) release(job);
      },
    );
  }
  return job.committing;
}

// Never the message, which could quote note content.
function logFailure(what: string, error: unknown): void {
  console.error(`Library import: ${what} (${(error as { code?: string })?.code ?? "error"})`);
}

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

async function runCommit(job: ImportJob): Promise<LibraryImportReceipt> {
  const { db } = job;
  const stop = () => {
    if (job.cancelled || db !== currentSqlite()) throw notFound();
  };
  stop();

  // 1. Everything must have arrived.
  const missing = missingParts(job);
  if (missing.notes.length || missing.chunks.length)
    throw new LibraryImportError(
      409,
      "IMPORT_INCOMPLETE",
      "Some notes haven’t finished uploading.",
      { missing },
    );

  // 2. Reassemble chunked bodies and verify their size, SHA-256 and UTF-8.
  const imports = [...job.entries.values()].filter((e) => e.action === "import");
  const readChunks = db.prepare(
    "SELECT data FROM temp.library_import_chunks WHERE job_id = ? AND source_id = ? ORDER BY idx",
  );
  const stagedRow = db.prepare(
    "SELECT sha256, markdown IS NOT NULL AS assembled FROM temp.library_import_staged WHERE job_id = ? AND source_id = ?",
  );
  for (const entry of imports) {
    if (entry.upload !== "chunks") continue;
    const row = stagedRow.get(job.id, entry.id) as { sha256: string; assembled: number };
    if (row.assembled) continue;
    const parts = (readChunks.all(job.id, entry.id) as unknown as Array<{ data: Uint8Array }>).map(
      (r) => r.data,
    );
    const body = Buffer.concat(parts);
    const corrupt = () =>
      new LibraryImportError(
        422,
        "IMPORT_CORRUPT",
        "A large note arrived damaged: its size or SHA-256 doesn’t match the archive. Nothing was imported.",
        { noteId: entry.id },
      );
    if (body.length !== entry.bytes || sha256(body) !== row.sha256) throw corrupt();
    const text = utf8DecodeExact(body);
    if (text === null) throw corrupt();
    stop();
    db.prepare(
      "UPDATE temp.library_import_staged SET markdown = ? WHERE job_id = ? AND source_id = ?",
    ).run(text, job.id, entry.id);
    db.prepare("DELETE FROM temp.library_import_chunks WHERE job_id = ? AND source_id = ?").run(
      job.id,
      entry.id,
    );
    await yieldLoop();
  }

  // 3. The preview must still describe this library.
  const entries = [...job.entries.values()];
  const stale = (ids: string[], reason: string) =>
    new LibraryImportError(
      409,
      "IMPORT_STALE",
      "Notes changed since the preview. Review the import again.",
      { notes: ids, reason },
    );
  if (receiptSeq(db) !== job.receiptSeq) throw stale([], "another-import");
  const now = await classify(db, entries);
  stop();
  const changed = entries
    .filter((e) => {
      const c = now.get(e.id)!;
      return (
        c.status !== e.observed.status ||
        (c.local?.id ?? null) !== e.observed.localId ||
        (c.local ? iso(c.local.updatedAt) : null) !== e.observed.localUpdatedAt ||
        (e.action === "reuse" && c.status !== "exact")
      );
    })
    .map((e) => e.id);
  if (changed.length) throw stale(changed, "changed");

  // 4. The complete map, before any rewrite. A new note takes the
  // placeholder an earlier import gave links to it, so they resolve.
  const filled = previousPlaceholders(
    db,
    imports.filter((e) => e.observed.status === "new").map((e) => e.id),
  );
  // The preview said which links this import repairs.
  const promised = imports
    .filter((e) => (filled.get(e.id) ?? null) !== e.observed.placeholder)
    .map((e) => e.id);
  if (promised.length) throw stale(promised, "changed");
  const map = new Map<string, { localId: string; kind: ImportMapKind }>();
  for (const e of entries)
    map.set(e.id, {
      localId:
        e.action === "import"
          ? filled.get(e.id) ?? new ObjectId().toHexString()
          : e.observed.localId!,
      kind: e.action === "import" ? "imported" : "reused",
    });

  // 5. Rewrite bound destinations, outside the write lock.
  const readBody = db.prepare(
    "SELECT markdown FROM temp.library_import_staged WHERE job_id = ? AND source_id = ?",
  );
  const writeFinal = db.prepare(
    "UPDATE temp.library_import_staged SET final_markdown = ?, local_id = ? WHERE job_id = ? AND source_id = ?",
  );
  const unresolved = new Map<string, string[]>();
  const rewritten = new Map<string, TargetRange[]>();
  const unreadable: string[] = [];
  const parser = new TargetParser(
    importSettings.parseTimeoutMs,
    importSettings.parseHeapMb,
    importSettings.startTimeoutMs,
  );
  job.parser = parser;
  try {
  for (const entry of imports) {
    const markdown = String((readBody.get(job.id, entry.id) as { markdown: string }).markdown);
    if (!mayContainBoundNoteLinks(markdown)) continue;
    if (exceedsParseBound(markdown) || exceedsParseMemory(markdown)) {
      unreadable.push(entry.id);
      continue;
    }
    let targets: TargetRange[];
    try {
      targets = await parser.parse(markdown);
    } catch (error) {
      // Cancelling ends the parser, which says nothing about the note.
      stop();
      if (error instanceof ParserUnavailable)
        throw new LibraryImportError(
          500,
          "IMPORT_FAILED",
          "Inkleaf couldn’t start its link checker. Nothing was imported. Restart the local server and try again.",
        );
      unreadable.push(entry.id);
      continue;
    } finally {
      // Dense bodies can take a minute each. A job being saved isn't idle.
      job.lastUsedAt = importSettings.now();
    }
    stop();
    rewritten.set(entry.id, targets);
    for (const [target] of targets)
      if (!map.has(target)) unresolved.set(target, []);
  }
  } finally {
    job.parser = null;
    parser.close();
  }
  // Report every such note at once, so the user leaves them out in one step.
  if (unreadable.length)
    throw new LibraryImportError(
      422,
      "IMPORT_NOTE_UNREADABLE",
      "Some notes’ links couldn’t be checked. Nothing was imported.",
      { notes: unreadable },
    );
  // Each target without a destination gets one placeholder, reused from an
  // earlier import when one recorded it, so links stay repairable and never
  // reach an unrelated local note.
  const earlier = previousPlaceholders(db, unresolved.keys());
  for (const target of unresolved.keys())
    map.set(target, {
      localId: earlier.get(target) ?? new ObjectId().toHexString(),
      kind: "placeholder",
    });
  for (const entry of imports) {
    const localId = map.get(entry.id)!.localId;
    const targets = rewritten.get(entry.id);
    if (!targets) {
      writeFinal.run(null, localId, job.id, entry.id);
      continue;
    }
    const markdown = String((readBody.get(job.id, entry.id) as { markdown: string }).markdown);
    const replacements: RangeReplacement[] = targets.map(([target, start, end]) => ({
      start,
      end,
      expected: markdown.slice(start, end),
      text: map.get(target)!.localId,
    }));
    writeFinal.run(applyRangeReplacements(markdown, replacements), localId, job.id, entry.id);
    await yieldLoop();
  }

  // 6. One transaction: every note and the receipt, or nothing.
  stop();
  const committedAt = Math.max(importSettings.now(), 1);
  const reused = entries.filter((e) => e.action === "reuse");
  const placeholders = [...map.entries()].filter(([, v]) => v.kind === "placeholder");
  importSettings.beforeTransaction?.();
  db.exec("BEGIN IMMEDIATE");
  let counts: LibraryImportReceipt["counts"];
  try {
    // Recheck what the preview saw under the write lock: cheap reads only.
    if (receiptSeq(db) !== job.receiptSeq) throw stale([], "another-import");
    const observed = db
      .prepare(
        `SELECT id, updated_at, purge_pending FROM notes
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(
        idList([
          ...entries.map((e) => e.id),
          ...entries.flatMap((e) => (e.observed.localId ? [e.observed.localId] : [])),
        ]),
      ) as unknown as Array<{ id: string; updated_at: number; purge_pending: number }>;
    const versions = new Map(observed.map((r) => [r.id, r]));
    const versionOf = (id: string) => {
      const local = versions.get(id);
      return local && local.purge_pending === 0 ? local.updated_at : null;
    };
    const moved = entries
      .filter((e) => {
        // A note with the archive's own ID that appeared or changed since the
        // check above, for example through a sync pull, may match now.
        if (versionOf(e.id) !== now.get(e.id)!.sameIdVersion) return true;
        if (!e.observed.localId) return false;
        const version = versionOf(e.observed.localId);
        return version === null || iso(version) !== e.observed.localUpdatedAt;
      })
      .map((e) => e.id);
    if (moved.length) throw stale(moved, "changed");
    const collisions = db
      .prepare("SELECT COUNT(*) AS n FROM notes WHERE id IN (SELECT value FROM json_each(?))")
      .get(
        idList([...map.values()].filter((v) => v.kind !== "reused").map((v) => v.localId)),
      ) as { n: number };
    if (collisions.n) throw stale([], "id-collision");
    // A placeholder taken and deleted again since the map was built.
    const taken = [...filled, ...earlier];
    const open = previousPlaceholders(db, taken.map(([source]) => source));
    if (taken.some(([source, localId]) => open.get(source) !== localId))
      throw stale([], "id-collision");

    const inserted = db
      .prepare(
        `INSERT INTO main.notes (id, title, markdown, tags, notebook_id, created_at, updated_at,
           deleted, deleted_at, dirty, purge_pending, embedding_pending)
         SELECT local_id, title, COALESCE(final_markdown, markdown), tags, notebook_id, created_at, ?,
           deleted_at IS NOT NULL, deleted_at, 1, 0,
           CASE WHEN COALESCE(final_markdown, markdown) != '' THEN 1 ELSE 0 END
         FROM temp.library_import_staged WHERE job_id = ?`,
      )
      .run(committedAt, job.id);
    if (Number(inserted.changes) !== imports.length)
      throw new Error("Import row count changed inside a transaction");
    const trash = Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM temp.library_import_staged WHERE job_id = ? AND deleted_at IS NOT NULL",
          )
          .get(job.id) as { n: number }
      ).n,
    );
    counts = {
      imported: imports.length,
      active: imports.length - trash,
      trash,
      reused: reused.length,
      placeholders: placeholders.length,
    };
    db.prepare(
      `INSERT INTO library_import_receipts (import_id, request_hash, exported_at, committed_at, counts)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(job.id, job.hash, job.exportedAt, committedAt, JSON.stringify(counts));
    db.prepare(
      `INSERT INTO library_import_entries
         (import_id, source_id, local_id, kind, fingerprint, archive_updated_at, applied_version)
       SELECT ?, source_id, local_id, 'imported', fingerprint, archive_updated_at, ?
       FROM temp.library_import_staged WHERE job_id = ?`,
    ).run(job.id, committedAt, job.id);
    const addEntry = db.prepare(
      `INSERT INTO library_import_entries
         (import_id, source_id, local_id, kind, fingerprint, archive_updated_at, applied_version)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    );
    for (const e of reused)
      addEntry.run(
        job.id,
        e.id,
        e.observed.localId,
        "reused",
        e.fingerprint,
        Date.parse(e.observed.localUpdatedAt!),
      );
    for (const [source, { localId }] of placeholders)
      addEntry.run(job.id, source, localId, "placeholder", null, null);
    importSettings.beforeCommit?.();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Already rolled back.
    }
    throw error;
  }

  // The notes are saved, so nothing from here on may fail the import. The
  // sync loop and the link index also find new notes without these requests.
  for (const step of [
    () => release(job),
    () => importSettings.requestSync(),
    () => imports.length && requestLinkIndex(),
  ])
    try {
      step();
    } catch (error) {
      logFailure("a step after the commit failed", error);
    }
  return {
    id: job.id,
    state: "committed",
    committedAt: iso(committedAt),
    exportedAt: iso(job.exportedAt),
    counts,
    idMap: Object.fromEntries(map),
    replayed: false,
  };
}
