import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NODE_ENV = "test";
process.env.SQLITE_PATH = ":memory:";
const { openStore } = await import("../src/db/sqlite.js");
const { copyLibrary, isEmptyLibrary, LibraryCopyError } = await import("../src/services/library-copy.service.js");

const A = "a".repeat(24);
const B = "b".repeat(24);

function folders(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "inkleaf-copy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, source: join(root, "old.db"), destination: join(root, "inkleaf.db") };
}
function addNote(db: DatabaseSync, id: string, title: string, deleted = 0) {
  db.prepare(
    "INSERT INTO notes (id, title, markdown, created_at, updated_at, deleted, dirty) VALUES (?, ?, ?, 1, 2, ?, 1)",
  ).run(id, title, `Body of ${title} [x](inkleaf:note/${A})`, deleted);
}
function fill(db: DatabaseSync) {
  addNote(db, A, "Orchard");
  addNote(db, B, "Trashed", 1);
  db.prepare(
    "INSERT INTO note_revisions VALUES ('r1', ?, 1, 1, 'edit', 'Old title', 'Old body', '[]', 'default', 1)",
  ).run(A);
  db.exec("INSERT INTO sync_state VALUES ('remote_identity', 'somewhere#inkleaf')");
}
const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
const refuses = (work: Promise<unknown>, message: RegExp) =>
  assert.rejects(work, (error: Error) => error instanceof LibraryCopyError && message.test(error.message));

test("a copy keeps notes, trash, history and sync state while the original is in use", async (t) => {
  const { root, source, destination } = folders(t);
  const live = openStore(source);
  t.after(() => live.close());
  fill(live);
  // The open connection leaves its changes in the write-ahead log.
  assert.ok(readFileSync(source + "-wal").length > 0);
  const [main, wal] = [readFileSync(source), readFileSync(source + "-wal")];

  assert.deepEqual(await copyLibrary(source, destination), { notes: 1, trashed: 1, revisions: 1 });

  assert.deepEqual(readFileSync(source), main, "the original must not change");
  assert.deepEqual(readFileSync(source + "-wal"), wal);
  assert.deepEqual(readdirSync(root).filter((f) => f.startsWith("inkleaf")), ["inkleaf.db"]);
  const copy = openStore(destination);
  t.after(() => copy.close());
  for (const sql of [
    "SELECT rowid, * FROM notes ORDER BY rowid",
    "SELECT * FROM note_revisions",
    "SELECT * FROM sync_state",
  ])
    assert.deepEqual(all(copy, sql), all(live, sql), sql);
  assert.deepEqual(
    all(copy, "SELECT n.id FROM notes_fts f JOIN notes n ON n.rowid = f.rowid WHERE notes_fts MATCH 'orchard'"),
    [{ id: A }],
  );
});

test("a library from before history and Trash dates is upgraded in the copy only", async (t) => {
  const { source, destination } = folders(t);
  const old = new DatabaseSync(source);
  old.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', markdown TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]', notebook_id TEXT NOT NULL DEFAULT 'default', created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
    embedding_pending INTEGER NOT NULL DEFAULT 0)`);
  addNote(old, A, "Early note");
  old.close();
  const before = readFileSync(source);
  assert.deepEqual(await copyLibrary(source, destination), { notes: 1, trashed: 0, revisions: 0 });
  assert.deepEqual(readFileSync(source), before);
  const copy = new DatabaseSync(destination);
  t.after(() => copy.close());
  assert.equal(all(copy, "SELECT * FROM notes WHERE purge_pending = 0").length, 1);
});

test("files that aren't a usable library are refused and leave nothing behind", async (t) => {
  const { root, source, destination } = folders(t);
  const text = join(root, "notes.txt");
  writeFileSync(text, "just some text, long enough to not look like an empty database file\n".repeat(20));
  const other = join(root, "other.db");
  const db = new DatabaseSync(other);
  db.exec("CREATE TABLE notes (id TEXT, body TEXT)");
  db.close();
  await refuses(copyLibrary(text, destination), /isn't an Inkleaf library/);
  await refuses(copyLibrary(other, destination), /isn't an Inkleaf library/);
  await refuses(copyLibrary(join(root, "gone.db"), destination), /no longer there/);

  const store = openStore(source);
  for (let i = 0; i < 400; i++) addNote(store, i.toString(16).padStart(24, "0"), "Note " + i);
  store.close();
  truncateSync(source, Math.floor(readFileSync(source).length / 8192) * 4096);
  await refuses(copyLibrary(source, destination), /damaged/);
  assert.deepEqual(readdirSync(root).filter((f) => f.startsWith("inkleaf")), []);
});

test("an existing library or its leftovers are never replaced", async (t) => {
  const { source, destination } = folders(t);
  const store = openStore(source);
  fill(store);
  store.close();
  writeFileSync(destination + "-wal", "old log");
  await refuses(copyLibrary(source, destination), /earlier library/);
  assert.equal(readFileSync(destination + "-wal", "utf8"), "old log");
  assert.ok(!existsSync(destination));
  rmSync(destination + "-wal");
  writeFileSync(destination, "mine");
  await refuses(copyLibrary(source, destination), /already has a library/);
  assert.equal(readFileSync(destination, "utf8"), "mine");
});

test("only an empty library is replaced", async (t) => {
  const { root, source, destination } = folders(t);
  const store = openStore(source);
  fill(store);
  store.close();
  assert.equal(isEmptyLibrary(destination), true);
  assert.ok(!existsSync(destination), "checking must not create a library");

  // Left by a crash: still empty, with its tables only in the log.
  const live = openStore(join(root, "live.db"));
  for (const suffix of ["", "-wal"])
    writeFileSync(destination + suffix, readFileSync(join(root, "live.db" + suffix)));
  live.close();
  assert.equal(isEmptyLibrary(destination), true);
  await copyLibrary(source, destination);
  assert.equal(isEmptyLibrary(destination), false);
  assert.deepEqual(readdirSync(root).filter((f) => f.startsWith("inkleaf")), ["inkleaf.db"]);

  // One note in Trash is enough to keep a library.
  rmSync(destination);
  const mine = openStore(destination);
  addNote(mine, B, "Only in Trash", 1);
  mine.close();
  const before = readFileSync(destination);
  await refuses(copyLibrary(source, destination), /already has a library/);
  assert.deepEqual(readFileSync(destination), before);
});
