// Local SQLite store — the offline source of truth for notes.
// Uses the built-in node:sqlite module (no native deps). Node may print an
// ExperimentalWarning for it on startup; this is harmless.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "fs";
import { dirname } from "path";
import { config } from "../config.js";
import type { NoteDTO } from "../types/index.js";

let db: DatabaseSync | null = null;

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS notes (
  id          TEXT PRIMARY KEY,            -- ObjectId hex string
  title       TEXT NOT NULL DEFAULT '',
  markdown    TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '[]',  -- JSON array of strings
  notebook_id TEXT NOT NULL DEFAULT 'default',
  created_at  INTEGER NOT NULL,            -- epoch ms
  updated_at  INTEGER NOT NULL,            -- epoch ms (last-write-wins key)
  deleted     INTEGER NOT NULL DEFAULT 0,  -- 1 = trashed (recoverable), hidden from reads
  deleted_at  INTEGER,                     -- epoch ms the note was trashed (NULL when active)
  dirty       INTEGER NOT NULL DEFAULT 0,  -- local change awaiting push
  purge_pending INTEGER NOT NULL DEFAULT 0, -- 1 = permanent delete awaiting remote removal
  embedding_pending INTEGER NOT NULL DEFAULT 0,
  edit_window_start INTEGER,
  synced_version INTEGER,
  bumped_from INTEGER,     -- last local timestamp before a sync-only collision bump
  history_version TEXT,
  -- Body with note links projected to their labels (1.9.0), indexed by FTS
  -- in place of markdown while search_source still equals markdown (the
  -- body it was built from). Both NULL when the projection equals the body.
  -- Only the link indexer writes them; a markdown edit makes them stale.
  search_markdown TEXT,
  search_source TEXT
);
CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);

-- The FTS5 index over notes is created by ensureSearchIndex() after the
-- column migrations below.

CREATE TABLE IF NOT EXISTS sync_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_revisions (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL,
  captured_at INTEGER NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('edit','sync','restore')),
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  tags TEXT NOT NULL,
  notebook_id TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_note_revisions_note_order ON note_revisions(note_id, updated_at DESC, id DESC);

-- Derived note-link index (1.9.0). Rebuildable from notes.markdown at any
-- time; older builds ignore these tables. One row per occurrence. Only the
-- source references notes: a target may be missing, trashed, purged or not
-- yet downloaded, so reads join the current notes for titles and state.
CREATE TABLE IF NOT EXISTS note_links (
  source_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL,           -- position among the source's occurrences
  target_id    TEXT,                       -- lowercase 24-hex; NULL = unbound [[Title]]
  label        TEXT NOT NULL,              -- normalized display label
  start_offset INTEGER NOT NULL,           -- UTF-16 range in the indexed markdown
  end_offset   INTEGER NOT NULL,
  -- Short excerpt of the indexed markdown around the occurrence, so reads
  -- never load source bodies. NULL until indexed by a build that stores it.
  context_before TEXT,
  context_text   TEXT,
  context_after  TEXT,
  PRIMARY KEY (source_id, ordinal)
);
-- The primary key indexes sources; this one serves backlinks.
CREATE INDEX IF NOT EXISTS idx_note_links_target ON note_links(target_id, source_id);

-- Internal destinations that do not form a valid link, such as
-- [x](inkleaf:note/123) or <inkleaf:note/…>. They stay readable Markdown
-- and never appear as outgoing links or backlinks, only as needing attention.
CREATE TABLE IF NOT EXISTS note_link_malformed (
  source_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL,           -- position among the source's malformed ranges
  reason       TEXT NOT NULL,              -- invalid-target, autolink, reference or definition
  label        TEXT NOT NULL,              -- authored link text, if any
  start_offset INTEGER NOT NULL,
  end_offset   INTEGER NOT NULL,
  context_before TEXT,
  context_text   TEXT,
  context_after  TEXT,
  PRIMARY KEY (source_id, ordinal)
);

-- Indexing work per source, including notes without links. A row is pending
-- until the rows above match the note's current markdown. Each enqueue bumps
-- generation, so a parse captured before a newer write never clears it.
CREATE TABLE IF NOT EXISTS link_index_state (
  source_id       TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  pending         INTEGER NOT NULL DEFAULT 1,
  generation      INTEGER NOT NULL DEFAULT 1,
  indexed_version INTEGER,                 -- notes.updated_at of the indexed markdown
  indexed_hash    TEXT,                    -- sha256 of the indexed markdown
  parser_version  INTEGER,                 -- NOTE_LINK_PARSER_VERSION used
  format_version  INTEGER,                 -- LINK_INDEX_FORMAT_VERSION used
  attempts        INTEGER NOT NULL DEFAULT 0,
  retry_at        INTEGER,                 -- epoch ms before which a failed row waits
  last_error      TEXT,                    -- short failure code, never note content
  -- Equals generation when this body cannot be parsed within the limits.
  -- Any newer write bumps generation, which makes it eligible again, and so
  -- does startup recovery under a different parser or format version.
  too_large_generation INTEGER,
  too_large_versions   TEXT                -- "parser:format" versions that gave up
);
CREATE INDEX IF NOT EXISTS idx_link_index_pending ON link_index_state(retry_at) WHERE pending = 1;

-- Receipts for "Create and link" (1.9.0), keyed by the client's operation
-- ID and written in the same transaction as the new note and the source
-- edit. A retry after a lost reply returns the committed IDs instead of
-- creating another note. Local only; never synced.
CREATE TABLE IF NOT EXISTS link_create_receipts (
  operation_id   TEXT PRIMARY KEY,
  request_hash   TEXT NOT NULL,            -- sha256 of the canonical request
  source_id      TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,         -- notes.updated_at written for the source
  created_at     INTEGER NOT NULL
);

-- Receipts for library imports (1.9.0), written in the same transaction as
-- the imported notes. They recognize an exact repeat of an earlier import and
-- answer a retried commit after a lost reply. Metadata only, never note
-- bodies. Local only; never synced. seq orders commits, so a preview taken
-- before another import committed is detected as stale.
CREATE TABLE IF NOT EXISTS library_import_receipts (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id    TEXT NOT NULL UNIQUE,       -- client-generated operation ID
  request_hash TEXT NOT NULL,              -- sha256 of the canonical job request
  exported_at  INTEGER NOT NULL,           -- the archive's snapshot time
  committed_at INTEGER NOT NULL,
  counts       TEXT NOT NULL               -- JSON counts returned to the client
);
-- The ID map of each import: every imported or reused note and every
-- placeholder allocated for a link target without a destination.
CREATE TABLE IF NOT EXISTS library_import_entries (
  import_id    TEXT NOT NULL REFERENCES library_import_receipts(import_id) ON DELETE CASCADE,
  source_id    TEXT NOT NULL,              -- ID in the archive
  local_id     TEXT NOT NULL,              -- ID in this library
  kind         TEXT NOT NULL CHECK(kind IN ('imported','reused','placeholder')),
  fingerprint  TEXT,                       -- importFingerprint; NULL for placeholders
  archive_updated_at INTEGER,              -- modification time in the archive (provenance)
  applied_version INTEGER,                 -- notes.updated_at written or reused
  retired      INTEGER NOT NULL DEFAULT 0, -- 1 = a note took this placeholder's ID, now or before
  PRIMARY KEY (import_id, source_id)
);
CREATE INDEX IF NOT EXISTS idx_library_import_entries_source ON library_import_entries(source_id);

-- Enqueue in the writer's own transaction: inserts (create, restore as copy,
-- import, sync pull) and actual markdown changes (edit, revision restore,
-- sync pull). Flag-only writes such as trash, restore, purge markers, dirty
-- or embedding flags never enqueue. These triggers live in the database, so
-- an older build sharing it enqueues its edits too.
CREATE TRIGGER IF NOT EXISTS note_links_enqueue_insert AFTER INSERT ON notes BEGIN
  INSERT INTO link_index_state (source_id, pending, generation) VALUES (new.id, 1, 1)
  ON CONFLICT(source_id) DO UPDATE SET pending = 1, generation = generation + 1,
    attempts = 0, retry_at = NULL, last_error = NULL;
END;
CREATE TRIGGER IF NOT EXISTS note_links_enqueue_update AFTER UPDATE OF markdown ON notes
WHEN old.markdown IS NOT new.markdown BEGIN
  INSERT INTO link_index_state (source_id, pending, generation) VALUES (new.id, 1, 1)
  ON CONFLICT(source_id) DO UPDATE SET pending = 1, generation = generation + 1,
    attempts = 0, retry_at = NULL, last_error = NULL;
END;
-- A timestamp-only write keeps the indexed rows valid. Follow the version so
-- startup can treat any other mismatch as an edit that bypassed the triggers.
CREATE TRIGGER IF NOT EXISTS note_links_follow_version AFTER UPDATE OF updated_at ON notes
WHEN old.markdown IS new.markdown AND old.updated_at IS NOT new.updated_at BEGIN
  UPDATE link_index_state SET indexed_version = new.updated_at
  WHERE source_id = new.id AND pending = 0 AND indexed_version = old.updated_at;
END;
`;

/** Triggers that keep link_index_state current; verified on startup. */
export const LINK_INDEX_TRIGGERS = [
  "note_links_enqueue_insert",
  "note_links_enqueue_update",
  "note_links_follow_version",
] as const;

// Wait this long for another connection, such as an older build sharing the
// file, instead of failing immediately with SQLITE_BUSY.
const BUSY_TIMEOUT_MS = 1000;

// Set the timeout first: switching to WAL needs the lock too. SQLite doesn't
// wait when two connections switch a new store at once, so try again here.
function configureLocking(database: DatabaseSync): void {
  database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  const until = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      database.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const busy = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
      if (busy !== 5 || Date.now() >= until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function getSqlite(): DatabaseSync {
  if (db) return db;
  mkdirSync(dirname(config.sqlitePath), { recursive: true });
  db = new DatabaseSync(config.sqlitePath);
  configureLocking(db);
  db.exec(SCHEMA);
  migrate(db);
  console.log(`Local SQLite store ready at ${config.sqlitePath}`);
  return db;
}

/**
 * Run an upgrade in one transaction if it's needed. Another process may be
 * upgrading the same store, so ask again once this one holds the write lock.
 */
function upgradeIf(database: DatabaseSync, needed: () => boolean, upgrade: () => void): void {
  if (!needed()) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    if (needed()) upgrade();
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// Additive schema migrations for stores created before a column existed.
// CREATE TABLE IF NOT EXISTS won't add columns to an existing table, so we
// add them here, guarded by a table_info check (idempotent).
function migrate(database: DatabaseSync): void {
  const cols = new Set(
    (
      database.prepare("PRAGMA table_info(notes)").all() as unknown as {
        name: string;
      }[]
    ).map((c) => c.name),
  );
  if (!cols.has("deleted_at")) {
    database.exec("ALTER TABLE notes ADD COLUMN deleted_at INTEGER");
  }
  if (!cols.has("purge_pending")) {
    database.exec(
      "ALTER TABLE notes ADD COLUMN purge_pending INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!cols.has("edit_window_start"))
    database.exec("ALTER TABLE notes ADD COLUMN edit_window_start INTEGER");
  if (!cols.has("bumped_from"))
    database.exec("ALTER TABLE notes ADD COLUMN bumped_from INTEGER");
  if (!cols.has("synced_version"))
    database.exec("ALTER TABLE notes ADD COLUMN synced_version INTEGER");
  if (!cols.has("history_version"))
    database.exec("ALTER TABLE notes ADD COLUMN history_version TEXT");
  const columnsOf = (table: string) =>
    new Set(
      (
        database.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
          name: string;
        }[]
      ).map((c) => c.name),
    );
  const lacking = (table: string, columns: [string, string][]) => {
    const present = columnsOf(table);
    return columns.filter(([column]) => !present.has(column));
  };
  const add = (table: string, columns: [string, string][]) => {
    for (const [column, type] of lacking(table, columns))
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  const searchCols: [string, string][] = [
    ["search_markdown", "TEXT"],
    ["search_source", "TEXT"],
  ];
  upgradeIf(
    database,
    () => lacking("notes", searchCols).length > 0,
    () => add("notes", searchCols),
  );
  ensureSearchIndex(database);
  const linkCols: [string, string][] = [
    ["context_before", "TEXT"],
    ["context_text", "TEXT"],
    ["context_after", "TEXT"],
  ];
  const stateCols: [string, string][] = [
    ["format_version", "INTEGER"],
    ["too_large_generation", "INTEGER"],
    ["too_large_versions", "TEXT"],
  ];
  upgradeIf(
    database,
    () => lacking("note_links", linkCols).length + lacking("link_index_state", stateCols).length > 0,
    () => {
      // Add the columns and requeue every source together, so an interrupted
      // upgrade never leaves current-looking rows without excerpts.
      const requeue =
        lacking("note_links", linkCols).length > 0 ||
        !columnsOf("link_index_state").has("format_version");
      add("note_links", linkCols);
      add("link_index_state", stateCols);
      if (requeue)
        database.exec(
          "UPDATE link_index_state SET pending = 1, generation = generation + 1, indexed_hash = NULL",
        );
    },
  );
  // Receipts written before 'retired' existed: a placeholder was taken if an
  // import wrote a note under its ID, or a note has it now.
  upgradeIf(
    database,
    () => !columnsOf("library_import_entries").has("retired"),
    () =>
      database.exec(`
        ALTER TABLE library_import_entries ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
        UPDATE library_import_entries SET retired = 1
        WHERE kind = 'placeholder' AND (
          local_id IN (SELECT local_id FROM library_import_entries WHERE kind = 'imported')
          OR local_id IN (SELECT id FROM notes));
      `),
  );
  // A trigger covers every way a note can take the ID: an import, a sync pull
  // or an older build sharing the file.
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_import_placeholders
      ON library_import_entries(local_id) WHERE kind = 'placeholder';
    CREATE TRIGGER IF NOT EXISTS library_import_retire AFTER INSERT ON notes BEGIN
      UPDATE library_import_entries SET retired = 1
      WHERE local_id = new.id AND kind = 'placeholder' AND retired = 0;
    END;
  `);
  // Enqueue every note without link state exactly once, trash included.
  // Existing state rows are left alone, so a second run changes nothing.
  database.exec(
    "INSERT OR IGNORE INTO link_index_state (source_id, pending, generation) SELECT id, 1, 1 FROM notes",
  );
}

// FTS5 over notes with an external content view, so the index and its
// snippets read the link-projected body: a search for "note", "inkleaf" or a
// generated ID never matches link destinations.
//
// The indexed text is a pure function of the row (`searchText`): the
// projection while it was built from the current markdown, else the
// markdown. Triggers never write to notes, so they are safe with
// recursive_triggers on or off, and every 'delete' repeats exactly what was
// inserted. Older builds sharing the file keep these objects (they only
// create theirs if absent), so their writes stay indexed.
const searchText = (row: "old" | "new" | null) => {
  const c = (name: string) => (row ? `${row}.${name}` : name);
  return `COALESCE(CASE WHEN ${c("search_source")} IS ${c("markdown")} THEN ${c("search_markdown")} END, ${c("markdown")})`;
};

const SEARCH_VIEW = `CREATE VIEW notes_fts_source AS
  SELECT rowid AS rowid, title, ${searchText(null)} AS markdown, tags FROM notes`;

const SEARCH_TRIGGERS: Record<string, string> = {
  notes_ai: `CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, markdown, tags)
  VALUES (new.rowid, new.title, ${searchText("new")}, new.tags);
END`,
  notes_ad: `CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, markdown, tags)
  VALUES ('delete', old.rowid, old.title, ${searchText("old")}, old.tags);
END`,
  // Flag-only writes don't affect FTS.
  notes_fts_update: `CREATE TRIGGER notes_fts_update
AFTER UPDATE OF title, markdown, tags, search_markdown, search_source ON notes
WHEN old.title IS NOT new.title OR old.tags IS NOT new.tags
  OR ${searchText("old")} IS NOT ${searchText("new")} BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, markdown, tags)
  VALUES ('delete', old.rowid, old.title, ${searchText("old")}, old.tags);
  INSERT INTO notes_fts(rowid, title, markdown, tags)
  VALUES (new.rowid, new.title, ${searchText("new")}, new.tags);
END`,
};

/** FTS triggers; startup repairs the index if any is missing or outdated. */
export const SEARCH_INDEX_TRIGGERS = Object.keys(SEARCH_TRIGGERS);

const normalizeSql = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** Whether the FTS table reads the projected body, and the whole index is current. */
function searchIndexState(database: DatabaseSync) {
  const objects = new Map(
    (
      database
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE name IN ('notes_fts', 'notes_fts_source', 'notes_au', 'notes_ai', 'notes_ad', 'notes_fts_update')",
        )
        .all() as { name: string; sql: string | null }[]
    ).map((o) => [o.name, normalizeSql(o.sql ?? "")]),
  );
  const ftsCurrent = objects.get("notes_fts")?.includes("notes_fts_source") ?? false;
  const current =
    ftsCurrent &&
    !objects.has("notes_au") &&
    objects.get("notes_fts_source") === normalizeSql(SEARCH_VIEW) &&
    SEARCH_INDEX_TRIGGERS.every(
      (name) => objects.get(name) === normalizeSql(SEARCH_TRIGGERS[name]),
    );
  return { ftsCurrent, current };
}

function ensureSearchIndex(database: DatabaseSync): void {
  // First start on this store, an index over raw markdown, or a missing or
  // outdated trigger (dropped by a tool, or from an earlier build): replace
  // the view and triggers, rebuild the index from the view, and queue
  // bodies whose projection is missing or stale. Note timestamps, dirty
  // and embedding flags are untouched.
  upgradeIf(
    database,
    () => !searchIndexState(database).current,
    () => {
      const { ftsCurrent } = searchIndexState(database);
      database.exec(`
        DROP TRIGGER IF EXISTS notes_au;
        DROP TRIGGER IF EXISTS notes_ai;
        DROP TRIGGER IF EXISTS notes_ad;
        DROP TRIGGER IF EXISTS notes_fts_update;
        DROP VIEW IF EXISTS notes_fts_source;
      `);
      if (!ftsCurrent) database.exec("DROP TABLE IF EXISTS notes_fts");
      database.exec(SEARCH_VIEW);
      database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        title, markdown, tags,
        content='notes_fts_source', content_rowid='rowid'
      )`);
      for (const sql of Object.values(SEARCH_TRIGGERS)) database.exec(sql);
      database.exec("INSERT INTO notes_fts(notes_fts) VALUES ('rebuild')");
      database.exec(
        `UPDATE link_index_state SET pending = 1, generation = generation + 1, indexed_hash = NULL
         WHERE source_id IN (SELECT id FROM notes WHERE search_source IS NOT markdown
           AND (markdown LIKE '%[[%' OR markdown LIKE '%inkleaf%' OR markdown LIKE '%&%'))`,
      );
    },
  );
}

// The open connection, without opening one. Connection-scoped state such as
// TEMP tables is invalid once this changes.
export function currentSqlite(): DatabaseSync | null {
  return db;
}

export function closeSqlite(): void {
  if (db) {
    db.close();
    db = null;
  }
}

export interface NoteRow {
  id: string;
  title: string;
  markdown: string;
  tags: string;
  notebook_id: string;
  created_at: number;
  updated_at: number;
  deleted: number;
  deleted_at: number | null;
  dirty: number;
  purge_pending: number;
  embedding_pending: number;
  edit_window_start: number | null;
  synced_version: number | null;
  bumped_from: number | null;
  history_version: string | null;
}

// Older clients allowed arbitrary JSON in tags. Keep valid entries readable.
export function parseTags(value: string): string[] {
  try {
    const tags: unknown = JSON.parse(value);
    return Array.isArray(tags)
      ? tags.filter((tag) => typeof tag === "string")
      : [];
  } catch {
    return [];
  }
}

// Maps a SQLite row to the wire shape the frontend already consumes
// (string _id, ISO date strings — identical to JSON-serialized Mongo docs).
export function rowToNote(row: NoteRow): NoteDTO {
  return {
    _id: row.id,
    title: row.title,
    markdown: row.markdown,
    tags: parseTags(row.tags),
    notebookId: row.notebook_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
  };
}

export function getSyncState(key: string): string | null {
  const row = getSqlite()
    .prepare("SELECT value FROM sync_state WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSyncState(key: string, value: string): void {
  getSqlite()
    .prepare(
      "INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}
