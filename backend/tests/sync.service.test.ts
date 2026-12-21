import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { collection } from "./helpers/collection.js";

process.env.SQLITE_PATH = ":memory:";
process.env.MONGODB_URI = "";
process.env.VOYAGE_API_KEY = "";
process.env.OPENAI_API_KEY = "";

const { getSqlite, setSyncState } = await import("../src/db/sqlite.js");
const { pullRemoteChanges, pushDirtyNotes, pushPendingEmbeddings } =
  await import("../src/services/sync.service.js");
const sqlite = getSqlite();

function note(
  id: string,
  fields: Partial<{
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
  }> = {},
) {
  sqlite
    .prepare(
      `INSERT INTO notes (id,title,markdown,tags,notebook_id,created_at,updated_at,deleted,deleted_at,dirty,purge_pending,embedding_pending)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      fields.title ?? "Title",
      fields.markdown ?? "Body",
      fields.tags ?? '["tag"]',
      fields.notebook_id ?? "default",
      fields.created_at ?? 10,
      fields.updated_at ?? 20,
      fields.deleted ?? 0,
      fields.deleted_at ?? null,
      fields.dirty ?? 1,
      fields.purge_pending ?? 0,
      fields.embedding_pending ?? 0,
    );
}
beforeEach(() => {
  sqlite.exec("DELETE FROM notes; DELETE FROM sync_state;");
});

test("soft delete pushes complete note content and tombstone", async () => {
  const id = new ObjectId().toHexString();
  note(id, { deleted: 1, deleted_at: 30, updated_at: 30 });
  const c = collection();
  await pushDirtyNotes(c);
  const d = (c as any).docs.get(id);
  assert.equal(d.title, "Title");
  assert.equal(d.markdown, "Body");
  assert.deepEqual(d.tags, ["tag"]);
  assert.equal(d.deletedAt.getTime(), 30);
  assert.equal(
    (sqlite.prepare("SELECT dirty FROM notes WHERE id=?").get(id) as any).dirty,
    0,
  );
});

test("older local delete yields to newer remote version", async () => {
  const id = new ObjectId().toHexString();
  note(id, { deleted: 1, deleted_at: 20, updated_at: 20 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    updatedAt: new Date(21),
    title: "remote",
    markdown: "body",
    tags: [],
    notebookId: "default",
    createdAt: new Date(1),
    deletedAt: null,
  });
  await pushDirtyNotes(c);
  assert.equal(
    (sqlite.prepare("SELECT dirty FROM notes WHERE id=?").get(id) as any).dirty,
    0,
  );
  await pullRemoteChanges(c);
  assert.equal(
    (sqlite.prepare("SELECT title FROM notes WHERE id=?").get(id) as any).title,
    "remote",
  );
});

test("late remote update below checkpoint is pulled; dirty local is retained", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0, updated_at: 10 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    title: "late",
    markdown: "v2",
    tags: ["x"],
    notebookId: "default",
    createdAt: new Date(1),
    updatedAt: new Date(15),
    deletedAt: null,
  });
  setSyncState("last_pull_at", "1000");
  await pullRemoteChanges(c);
  assert.equal(
    (sqlite.prepare("SELECT title FROM notes WHERE id=?").get(id) as any).title,
    "late",
  );
  sqlite
    .prepare(
      "UPDATE notes SET title='local', dirty=1, updated_at=12 WHERE id=?",
    )
    .run(id);
  c.docs.get(id).updatedAt = new Date(16);
  c.docs.get(id).title = "remote newer";
  await pullRemoteChanges(c);
  assert.equal(
    (sqlite.prepare("SELECT title,dirty FROM notes WHERE id=?").get(id) as any)
      .title,
    "local",
  );
});

test("remote permanent deletion removes clean trashed local row", async () => {
  const id = new ObjectId().toHexString();
  note(id, { deleted: 1, dirty: 0 });
  await pullRemoteChanges(collection());
  assert.equal(
    sqlite.prepare("SELECT id FROM notes WHERE id=?").get(id),
    undefined,
  );
});

test("legacy incomplete tombstone preserves local content", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0, updated_at: 10 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    updatedAt: new Date(15),
    deletedAt: new Date(14),
  });
  await pullRemoteChanges(c);
  const row = sqlite
    .prepare("SELECT title,markdown,deleted FROM notes WHERE id=?")
    .get(id) as any;
  assert.equal(row.title, "Title");
  assert.equal(row.markdown, "Body");
  assert.equal(row.deleted, 1);
});

test("remote version change between lookup and write is not overwritten", async () => {
  const id = new ObjectId().toHexString();
  note(id, { updated_at: 20 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    title: "remote old",
    updatedAt: new Date(10),
  });
  c.beforeUpdate = (filter: any) => {
    if (filter.updatedAt) c.docs.get(id).updatedAt = new Date(21);
  };
  await pushDirtyNotes(c);
  assert.equal(c.docs.get(id).title, "remote old");
  assert.equal(
    (sqlite.prepare("SELECT dirty FROM notes WHERE id=?").get(id) as any).dirty,
    1,
  );
});

test("local edit during the remote document read is preserved", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0, updated_at: 10 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    title: "remote",
    markdown: "body",
    tags: [],
    notebookId: "default",
    createdAt: new Date(1),
    updatedAt: new Date(20),
    deletedAt: null,
  });
  c.beforeDocumentRead = () =>
    sqlite
      .prepare(
        "UPDATE notes SET title='local edit', dirty=1, updated_at=21 WHERE id=?",
      )
      .run(id);
  await pullRemoteChanges(c);
  const row = sqlite
    .prepare("SELECT title,dirty FROM notes WHERE id=?")
    .get(id) as any;
  assert.equal(row.title, "local edit");
  assert.equal(row.dirty, 1);
});

test("embedding generated for an obsolete local version is not written", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0, embedding_pending: 1, updated_at: 20 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    updatedAt: new Date(20),
    deletedAt: null,
  });
  await pushPendingEmbeddings(c, async () => {
    sqlite
      .prepare("UPDATE notes SET updated_at=21, dirty=1 WHERE id=?")
      .run(id);
    return [1, 2];
  });
  assert.equal(c.docs.get(id).embedding, undefined);
  assert.equal(
    (
      sqlite
        .prepare("SELECT embedding_pending FROM notes WHERE id=?")
        .get(id) as any
    ).embedding_pending,
    1,
  );
});

test("embedding preflight skips absent, stale, deleted, and malformed remote versions", async () => {
  const ids = Array.from({ length: 4 }, () => new ObjectId().toHexString());
  ids.forEach((id) =>
    note(id, { dirty: 0, embedding_pending: 1, updated_at: 20 }),
  );
  const c: any = collection();
  c.docs.set(ids[1], {
    _id: new ObjectId(ids[1]),
    updatedAt: new Date(19),
    deletedAt: null,
  });
  c.docs.set(ids[2], {
    _id: new ObjectId(ids[2]),
    updatedAt: new Date(20),
    deletedAt: new Date(21),
  });
  c.docs.set(ids[3], {
    _id: new ObjectId(ids[3]),
    updatedAt: undefined,
    deletedAt: null,
  });
  let calls = 0;
  await pushPendingEmbeddings(c, async () => {
    calls++;
    return [1, 2];
  });
  assert.equal(calls, 0);
  assert.equal(
    (
      sqlite
        .prepare("SELECT COUNT(*) AS c FROM notes WHERE embedding_pending=1")
        .get() as any
    ).c,
    4,
  );
});

test("local edit during embedding preflight avoids provider call", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0, embedding_pending: 1, updated_at: 20 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    updatedAt: new Date(20),
    deletedAt: null,
  });
  c.beforeFindOne = () =>
    sqlite
      .prepare("UPDATE notes SET updated_at=21, dirty=1 WHERE id=?")
      .run(id);
  let calls = 0;
  await pushPendingEmbeddings(c, async () => {
    calls++;
    return [1, 2];
  });
  assert.equal(calls, 0);
});

test("a remote change during inference blocks the write and further charges until versions match", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0, embedding_pending: 1, updated_at: 20 });
  const c: any = collection();
  const remote = { _id: new ObjectId(id), updatedAt: new Date(20) };
  c.docs.set(id, remote);
  let calls = 0;
  const embed = async () => {
    calls++;
    if (calls === 1) remote.updatedAt = new Date(21);
    return [1, 2];
  };

  await pushPendingEmbeddings(c, embed);
  await pushPendingEmbeddings(c, embed);
  assert.equal(calls, 1);
  assert.equal(c.docs.get(id).embedding, undefined);
  const pending = sqlite.prepare(
    "SELECT embedding_pending FROM notes WHERE id = ?",
  );
  assert.equal(pending.get(id)?.embedding_pending, 1);

  sqlite.prepare("UPDATE notes SET updated_at = 21 WHERE id = ?").run(id);
  await pushPendingEmbeddings(c, embed);
  await pushPendingEmbeddings(c, embed);
  assert.equal(calls, 2);
  assert.deepEqual(c.docs.get(id).embedding, [1, 2]);
  assert.equal(pending.get(id)?.embedding_pending, 0);
});
