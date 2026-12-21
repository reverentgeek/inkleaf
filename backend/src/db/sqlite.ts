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
PRAGMA journal_mode = WAL;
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
  history_version TEXT
);
CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);

-- External-content FTS5 index over notes, kept in sync via triggers
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  title, markdown, tags,
  content='notes', content_rowid='rowid'
);
CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, markdown, tags)
  VALUES (new.rowid, new.title, new.markdown, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, markdown, tags)
  VALUES ('delete', old.rowid, old.title, old.markdown, old.tags);
END;
-- Replace the legacy trigger once. Flag-only sync writes don't affect FTS.
DROP TRIGGER IF EXISTS notes_au;
CREATE TRIGGER IF NOT EXISTS notes_fts_update AFTER UPDATE OF title, markdown, tags ON notes
WHEN old.title != new.title OR old.markdown != new.markdown OR old.tags != new.tags BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, markdown, tags)
  VALUES ('delete', old.rowid, old.title, old.markdown, old.tags);
  INSERT INTO notes_fts(rowid, title, markdown, tags)
  VALUES (new.rowid, new.title, new.markdown, new.tags);
END;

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
`;

export function getSqlite(): DatabaseSync {
  if (db) return db;
  mkdirSync(dirname(config.sqlitePath), { recursive: true });
  db = new DatabaseSync(config.sqlitePath);
  db.exec(SCHEMA);
  migrate(db);
  console.log(`Local SQLite store ready at ${config.sqlitePath}`);
  return db;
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
