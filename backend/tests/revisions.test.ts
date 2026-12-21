import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NoteRow } from "../src/db/sqlite.js";
import type { Server } from "node:http";

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  OPENAI_API_KEY: "",
  VOYAGE_API_KEY: "",
});
const { app } = await import("../src/app.js");
const { getSqlite, closeSqlite } = await import("../src/db/sqlite.js");
const { REVISION_LIMIT, captureRevision, listRevisions } =
  await import("../src/services/revisions.service.js");
let server: Server;
let base = "";
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const a = server.address();
  assert.ok(a && typeof a === "object");
  base = `http://127.0.0.1:${a.port}/api`;
});
after(() => server.close());
function req(path: string, method = "GET", body?: unknown) {
  return fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("revision snapshots, restore copy and guarded replacement", async () => {
  const note = await (
    await req("/notes", "POST", {
      title: "first",
      markdown: "body",
      tags: ["x"],
    })
  ).json();
  const path = `/notes/${note._id}`;
  await req(path, "PUT", {
    title: "second",
    expectedUpdatedAt: note.updatedAt,
  });
  const summaries = await (await req(path + "/revisions")).json();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].title, "first");
  const rev = await (await req(path + "/revisions/" + summaries[0].id)).json();
  assert.deepEqual(rev.tags, ["x"]);
  assert.equal(rev.markdown, "body");
  const copy = await (
    await req(path + "/revisions/" + rev.id + "/restore", "POST", {})
  ).json();
  assert.notEqual(copy._id, note._id);
  assert.equal(copy.title, "first");
  assert.equal(
    (
      await req(path + "/revisions/" + rev.id + "/restore", "POST", {
        mode: "replace",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await req(path + "/revisions/" + rev.id + "/restore", "POST", {
        mode: "replace",
        expectedUpdatedAt: note.updatedAt,
      })
    ).status,
    409,
  );
  assert.equal((await (await req(path)).json()).title, "second");
  assert.equal(listRevisions(note._id).length, 1);
  const replaced = await req(
    path + "/revisions/" + rev.id + "/restore",
    "POST",
    {
      mode: "replace",
      expectedUpdatedAt: (await (await req(path)).json()).updatedAt,
    },
  );
  assert.equal(replaced.status, 200);
  assert.equal((await replaced.json()).title, "first");
});

test("retention keeps the latest distinct versions and retries are idempotent", async () => {
  const note = await (
    await req("/notes", "POST", { title: "retention" })
  ).json();
  const row = getSqlite()
    .prepare("SELECT * FROM notes WHERE id=?")
    .get(note._id) as unknown as NoteRow;
  for (let i = 0; i < REVISION_LIMIT + 3; i++) {
    const prior = { ...row, updated_at: 1000 + i, title: String(i) };
    captureRevision(prior, "sync");
    captureRevision(prior, "edit");
  }
  const revisions = listRevisions(row.id);
  assert.equal(revisions.length, REVISION_LIMIT);
  assert.equal(revisions.at(-1)?.title, "3");
  assert.equal(revisions[0].title, String(REVISION_LIMIT + 2));
  assert.equal(revisions[0].source, "sync");
});

test("autosaves coalesce without hiding the next editing interval", async () => {
  const note = await (await req("/notes", "POST", { title: "before" })).json();
  const path = "/notes/" + note._id;
  await req(path, "PUT", { title: "before" });
  assert.equal(listRevisions(note._id).length, 0);
  await req(path, "PUT", { title: "after" });
  await req(path, "PUT", { title: "after typing" });
  assert.deepEqual(
    listRevisions(note._id).map((r) => r.title),
    ["before"],
  );
  getSqlite()
    .prepare("UPDATE notes SET edit_window_start=? WHERE id=?")
    .run(Date.now() - 300001, note._id);
  await req(path, "PUT", { tags: ["next"] });
  assert.deepEqual(
    listRevisions(note._id).map((r) => r.title),
    ["after typing", "before"],
  );
});

test("note deletion cascades revisions; trash endpoints do not expose them", async () => {
  const n = await (await req("/notes", "POST", { title: "retain" })).json();
  await req(`/notes/${n._id}`, "PUT", { title: "changed" });
  const path = `/notes/${n._id}`;
  assert.ok((await (await req(path + "/revisions")).json()).length);
  const [revision] = listRevisions(n._id);
  await req(path, "DELETE");
  assert.equal(
    (await req(path + "/revisions/" + revision.id + "/restore", "POST", {}))
      .status,
    404,
  );
  assert.equal((await req(path + "/revisions")).status, 404);
  getSqlite().prepare("DELETE FROM notes WHERE id=?").run(n._id);
  assert.equal(
    (
      getSqlite()
        .prepare("SELECT count(*) n FROM note_revisions WHERE note_id=$id")
        .get({ $id: n._id }) as { n: number }
    ).n,
    0,
  );
});

test("revision capture rolls back with a failed note update", async () => {
  const n = await (await req("/notes", "POST", { title: "before" })).json();
  const db = getSqlite();
  db.exec(
    "CREATE TRIGGER reject_revision_test BEFORE UPDATE ON notes BEGIN SELECT RAISE(ABORT,'test rollback'); END",
  );
  try {
    assert.equal(
      (await req(`/notes/${n._id}`, "PUT", { title: "after" })).status,
      500,
    );
    assert.equal(
      (
        db
          .prepare("SELECT count(*) n FROM note_revisions WHERE note_id=$id")
          .get({ $id: n._id }) as { n: number }
      ).n,
      0,
    );
  } finally {
    db.exec("DROP TRIGGER reject_revision_test");
  }
});

test("opening an existing 1.6.3 library twice preserves notes and revisions", async () => {
  const { config } = await import("../src/config.js");
  const dir = mkdtempSync(join(tmpdir(), "inkleaf-migration-"));
  const sqlitePath = join(dir, "old.db");
  const original = config.sqlitePath;
  closeSqlite();
  try {
    const old = new DatabaseSync(sqlitePath);
    old.exec(`CREATE TABLE notes(
      id TEXT PRIMARY KEY, title TEXT, markdown TEXT, tags TEXT, notebook_id TEXT,
      created_at INTEGER, updated_at INTEGER, deleted INTEGER, deleted_at INTEGER,
      dirty INTEGER, purge_pending INTEGER, embedding_pending INTEGER);
      INSERT INTO notes VALUES ('old','Original','Text','[]','default',10,20,0,NULL,0,0,0);`);
    old.close();
    Object.assign(config, { sqlitePath });
    const row = getSqlite()
      .prepare("SELECT * FROM notes WHERE id='old'")
      .get() as unknown as NoteRow;
    assert.equal(row.history_version, null);
    assert.equal(row.synced_version, null);
    assert.equal(row.edit_window_start, null);
    captureRevision(row, "sync");
    closeSqlite();
    assert.equal(
      getSqlite().prepare("SELECT title FROM notes WHERE id='old'").get()
        ?.title,
      "Original",
    );
    assert.equal(listRevisions("old").length, 1);
  } finally {
    closeSqlite();
    Object.assign(config, { sqlitePath: original });
    rmSync(dir, { recursive: true, force: true });
  }
});
