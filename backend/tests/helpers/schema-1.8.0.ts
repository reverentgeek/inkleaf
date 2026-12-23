// Schema of a 1.8.0 store, copied from v1.8.0 backend/src/db/sqlite.ts.
export const SCHEMA_1_8_0 = `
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
