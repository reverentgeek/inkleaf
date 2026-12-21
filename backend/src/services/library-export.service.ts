// Read-only library export jobs. Creating a job copies one consistent SQLite
// snapshot of saved notes into a connection-private TEMP table inside a single
// read transaction, then releases that transaction immediately. The webview
// pages through the copy once while it builds the archive, so later edits,
// sync pulls and trash changes can't mix two versions into one export.
//
// TEMP tables belong to this process's SQLite connection. A restart or
// closeSqlite() discards them with the connection, so no cleanup can be
// missed. DELETE, sent by the client when it finishes or cancels, and expiry
// drop them explicitly.
// Never log note bodies, titles or paths from here.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  IMPORT_ENVELOPE_RESERVE_BYTES,
  IMPORT_REQUEST_LIMIT_BYTES,
  LIBRARY_ARCHIVE_LIMITS,
  importRequestBytes,
  MAX_ISO_TIME,
  MIN_ISO_TIME,
  type LibraryExportJob,
  type LibraryExportPage,
  type LibraryExportPreflight,
  type LibraryExportRecord,
  type OversizedNote,
} from "@inkleaf/library-archive";
import { currentSqlite, getSqlite, parseTags } from "../db/sqlite.js";

export const exportSettings = {
  /** Release a job this long after its last request. */
  idleMs: 2 * 60_000,
  /** Release a job this long after creation, even while in use. */
  maxAgeMs: 30 * 60_000,
  /** Concurrent jobs. A second window can export while one is running. */
  maxJobs: 2,
  /** Rows per page, and a soft cap on body bytes per page. */
  pageNotes: 200,
  pageBytes: 4 * 1024 * 1024,
  maxNotes: LIBRARY_ARCHIVE_LIMITS.maxNotes as number,
  maxBodyBytes: LIBRARY_ARCHIVE_LIMITS.maxBodyBytes as number,
  now: () => Date.now(),
};

export class LibraryExportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

interface ExportJob {
  id: string;
  table: string;
  db: DatabaseSync;
  createdAt: number;
  lastUsedAt: number;
  total: number;
  /** Highest seq already served. The next page starts after it. */
  served: number;
  /** Cursor of the last page served, accepted again to retry a lost reply. */
  previousCursor: number | null;
  summary: Omit<LibraryExportJob, "expiresAt">;
}

const jobs = new Map<string, ExportJob>();
let sweeper: ReturnType<typeof setInterval> | undefined;
export const EXPORT_ID = /^[0-9a-f]{32}$/;

interface SnapshotRow {
  seq: number;
  id: string;
  title: string;
  markdown: string;
  tags: string;
  notebook_id: string;
  created_at: number;
  updated_at: number;
  deleted: number;
  deleted_at: number | null;
}

function release(job: ExportJob): void {
  jobs.delete(job.id);
  try {
    job.db.exec(`DROP TABLE IF EXISTS temp.${job.table}`);
  } catch {
    // The connection closed, which already discarded its TEMP tables.
  }
  if (!jobs.size && sweeper) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

function expiresAt(job: ExportJob): number {
  return Math.min(
    job.lastUsedAt + exportSettings.idleMs,
    job.createdAt + exportSettings.maxAgeMs,
  );
}

/** Release expired jobs and jobs whose SQLite connection was replaced. */
export function sweepExportJobs(): void {
  const now = exportSettings.now();
  const db = currentSqlite();
  for (const job of [...jobs.values()])
    if (job.db !== db || now >= expiresAt(job)) release(job);
}

function withExpiry(job: ExportJob): LibraryExportJob {
  return {
    ...job.summary,
    expiresAt: new Date(expiresAt(job)).toISOString(),
  };
}

const SELECTED = "FROM main.notes WHERE purge_pending = 0 AND (deleted = 0 OR ?)";

// SQLite reports a full temporary store as SQLITE_FULL (13).
function isDiskFull(error: unknown): boolean {
  const code = (error as { errcode?: number }).errcode;
  return (
    (typeof code === "number" && (code & 0xff) === 13) ||
    /database or disk is full/i.test(String((error as Error)?.message))
  );
}

/**
 * Snapshot saved notes for export. Active notes are always included, Trash
 * only when requested, and pending purges never. Totals, limits and
 * timestamps are checked inside the same read transaction before anything is
 * copied, so an oversized or unexportable library costs no TEMP space.
 */
export function createExportJob(includeTrash: boolean): LibraryExportJob {
  sweepExportJobs();
  if (jobs.size >= exportSettings.maxJobs) {
    // A job that never served a page was most likely abandoned between
    // creation and its first read, for example by a closed window. Evict the
    // oldest such job rather than refusing. Jobs mid-stream stay protected.
    const idle = [...jobs.values()]
      .filter((job) => job.previousCursor === null)
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (idle) release(idle);
  }
  if (jobs.size >= exportSettings.maxJobs)
    throw new LibraryExportError(
      429,
      "EXPORT_BUSY",
      "Another library export is still running. Finish or cancel it first.",
    );

  const db = getSqlite();
  const id = randomBytes(16).toString("hex");
  const table = `library_export_${id}`;
  const trashFlag = includeTrash ? 1 : 0;
  const snapshotAt = exportSettings.now();
  let summary: Omit<LibraryExportJob, "expiresAt">;
  let total: number;
  // One read transaction covers the totals, the checks and the copy. It
  // never waits on I/O or the user, and ends before the response is sent.
  db.exec("BEGIN");
  try {
    const stats = db
      .prepare(
        `SELECT COUNT(*) AS total, SUM(deleted) AS trash, SUM(dirty) AS unsynced,
                SUM(length(CAST(markdown AS BLOB))) AS bytes ${SELECTED}`,
      )
      .get(trashFlag) as {
      total: number;
      trash: number | null;
      unsynced: number | null;
      bytes: number | null;
    };
    total = stats.total;
    const trash = Number(stats.trash ?? 0);
    summary = {
      id,
      snapshotAt: new Date(snapshotAt).toISOString(),
      includesTrash: includeTrash,
      counts: { active: total - trash, trash, total },
      bodyBytes: Number(stats.bytes ?? 0),
      unsynced: Number(stats.unsynced ?? 0),
      cursor: "0",
      tooLargeToImport: { count: 0, ids: [], notes: [] },
    };
    if (
      total > exportSettings.maxNotes ||
      summary.bodyBytes > exportSettings.maxBodyBytes
    )
      throw new LibraryExportError(
        413,
        "EXPORT_TOO_LARGE",
        "This library is larger than one archive supports.",
        {
          counts: summary.counts,
          bodyBytes: summary.bodyBytes,
          limits: {
            maxNotes: exportSettings.maxNotes,
            maxBodyBytes: exportSettings.maxBodyBytes,
          },
        },
      );
    // The manifest needs canonical ISO timestamps (years 0000–9999). Name
    // the first note that can't be represented instead of failing later.
    const outOfRange = (column: string) =>
      `(${column} IS NOT NULL AND (${column} < ${MIN_ISO_TIME} OR ${column} > ${MAX_ISO_TIME}))`;
    const unexportable = db
      .prepare(
        `SELECT id, title ${SELECTED} AND (${outOfRange("created_at")} OR ${outOfRange("updated_at")}
           OR (deleted = 1 AND ${outOfRange("deleted_at")}))
         ORDER BY created_at, id LIMIT 1`,
      )
      .get(trashFlag) as { id: string; title: string } | undefined;
    if (unexportable)
      throw new LibraryExportError(
        422,
        "EXPORT_INVALID_NOTE",
        `“${String(unexportable.title) || "Untitled"}” has a date outside the years 0000–9999, so it can’t be exported. Edit or remove that note, then try again.`,
        { noteId: unexportable.id },
      );

    summary.tooLargeToImport = findOversized(db, trashFlag);

    db.exec(`CREATE TEMP TABLE ${table} (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      tags TEXT NOT NULL,
      notebook_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL,
      deleted_at INTEGER
    )`);
    const copied = db
      .prepare(
        `INSERT INTO temp.${table}
           (id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at)
         SELECT id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at
         ${SELECTED} ORDER BY created_at, id`,
      )
      .run(trashFlag);
    if (Number(copied.changes) !== total)
      throw new Error("Export snapshot row count changed inside a transaction");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    try {
      db.exec(`DROP TABLE IF EXISTS temp.${table}`);
    } catch {
      // Rolled back with the transaction.
    }
    if (isDiskFull(error))
      throw new LibraryExportError(
        507,
        "EXPORT_NO_SPACE",
        "There isn’t enough disk space to prepare the export. Free some space and try again.",
      );
    throw error;
  }

  const job: ExportJob = {
    id,
    table,
    db,
    createdAt: snapshotAt,
    lastUsedAt: snapshotAt,
    total,
    served: 0,
    previousCursor: null,
    summary,
  };
  jobs.set(id, job);
  sweeper ??= setInterval(sweepExportJobs, 30_000);
  sweeper.unref?.();
  return withExpiry(job);
}

const OVERSIZED_LISTED = 50;

/**
 * Notes too large to import again under the shared `importRequestBytes` rule,
 * found without loading bodies into JavaScript. SQLite's json_quote escapes
 * text exactly as JSON.stringify does, so the quoted body length stands in
 * for the body inside the request, and the rule runs on the other fields.
 * The prefilter only over-selects: it counts tags twice and adds a margin for
 * the fixed fields.
 */
function findOversized(
  db: DatabaseSync,
  trashFlag: number,
): LibraryExportJob["tooLargeToImport"] {
  const quoted = (column: string) => `length(CAST(json_quote(${column}) AS BLOB))`;
  const candidates = db
    .prepare(
      // Materialized, so each body is quoted once and only metadata is kept.
      `WITH sized AS MATERIALIZED (
         SELECT id, title, tags, notebook_id, created_at, updated_at, deleted, deleted_at,
           ${quoted("markdown")} AS quoted_body, length(CAST(markdown AS BLOB)) AS body_bytes
         ${SELECTED})
       SELECT * FROM sized
       WHERE quoted_body + ${quoted("title")} + ${quoted("notebook_id")}
         + 2 * length(CAST(tags AS BLOB)) + 1024 > ?`,
    )
    .all(
      trashFlag,
      IMPORT_REQUEST_LIMIT_BYTES - IMPORT_ENVELOPE_RESERVE_BYTES,
    ) as unknown as (Omit<SnapshotRow, "markdown" | "seq"> & {
    quoted_body: number;
    body_bytes: number;
  })[];
  const oversized: OversizedNote[] = [];
  for (const row of candidates) {
    const record = toRecord({ ...row, seq: 0, markdown: "" });
    // An empty body serializes as "", two bytes.
    const requestBytes = importRequestBytes(record) - 2 + Number(row.quoted_body);
    if (requestBytes > IMPORT_REQUEST_LIMIT_BYTES)
      oversized.push({
        id: record.id,
        title: record.title,
        bodyBytes: Number(row.body_bytes),
        requestBytes,
      });
  }
  oversized.sort((a, b) => b.requestBytes - a.requestBytes || (a.id < b.id ? -1 : 1));
  return {
    count: oversized.length,
    ids: oversized.map((n) => n.id).sort(),
    notes: oversized.slice(0, OVERSIZED_LISTED),
  };
}

/**
 * The import-size report for the notes an export would select, without
 * creating a job. The dialog shows it before the save dialog. The job repeats
 * the check on its snapshot, and the client stops if the two differ.
 */
export function exportPreflight(includeTrash: boolean): LibraryExportPreflight {
  return {
    includesTrash: includeTrash,
    tooLargeToImport: findOversized(getSqlite(), includeTrash ? 1 : 0),
  };
}

function toRecord(row: SnapshotRow): LibraryExportRecord {
  const deletedAt = row.deleted ? (row.deleted_at ?? row.updated_at) : null;
  return {
    id: row.id,
    title: String(row.title),
    markdown: String(row.markdown),
    tags: parseTags(row.tags),
    // Format v1 requires a notebook. Older writes and sync could store ''.
    notebookId: row.notebook_id ? String(row.notebook_id) : "default",
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    // Legacy rows can be trashed without a timestamp. The manifest marks
    // Trash by deletedAt, so fall back to the last modification time.
    deletedAt: deletedAt === null ? null : new Date(deletedAt).toISOString(),
  };
}

/**
 * Return the page after `cursor`. Pages are served in order. The client may
 * repeat only its latest cursor, to recover a lost reply, including after the
 * final page. The job stays until DELETE or expiry.
 */
export function readExportPage(id: string, cursor: number): LibraryExportPage {
  sweepExportJobs();
  const job = jobs.get(id);
  if (!job)
    throw new LibraryExportError(
      404,
      "EXPORT_NOT_FOUND",
      "This export expired or was cancelled. Start the export again.",
    );
  let after: number;
  const unread = job.served < job.total || job.previousCursor === null;
  if (cursor === job.served && unread) after = job.served;
  else if (cursor === job.previousCursor) after = cursor;
  else
    throw new LibraryExportError(
      409,
      "EXPORT_CURSOR",
      "Export pages must be read once, in order. Start the export again.",
    );

  // Measure before loading bodies so a page of large notes stays bounded.
  const sizes = job.db
    .prepare(
      `SELECT seq, length(CAST(markdown AS BLOB)) AS bytes FROM temp.${job.table}
       WHERE seq > ? ORDER BY seq LIMIT ?`,
    )
    .all(after, exportSettings.pageNotes) as { seq: number; bytes: number }[];
  let last = after;
  let bytes = 0;
  for (const row of sizes) {
    if (last !== after && bytes + row.bytes > exportSettings.pageBytes) break;
    bytes += row.bytes;
    last = row.seq;
  }
  const rows = job.db
    .prepare(
      `SELECT * FROM temp.${job.table} WHERE seq > ? AND seq <= ? ORDER BY seq`,
    )
    .all(after, last) as unknown as SnapshotRow[];

  job.previousCursor = after;
  job.served = last;
  job.lastUsedAt = exportSettings.now();
  return {
    notes: rows.map(toRecord),
    nextCursor: last >= job.total ? null : String(last),
  };
}

/** Cancel or finish a job. Returns false if it was already released. */
export function deleteExportJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  release(job);
  return true;
}

/** Number of live jobs, for tests and diagnostics. */
export function activeExportJobs(): number {
  return jobs.size;
}
