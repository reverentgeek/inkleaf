import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ObjectId, type Db } from "mongodb";
import { collection } from "./helpers/collection.js";

process.env.SQLITE_PATH = ":memory:";
process.env.MONGODB_URI = "";
process.env.VOYAGE_API_KEY = "";
process.env.OPENAI_API_KEY = "";

const { getSqlite, setSyncState } = await import("../src/db/sqlite.js");
const {
  getSyncStatus,
  pullRemoteChanges,
  pushDirtyNotes,
  pushPendingEmbeddings,
} = await import("../src/services/sync.service.js");
const { deleteNote, restoreNote, updateNote } = await import("../src/services/notes.service.js");
const { ensureRevisionIndex, pendingRevisions, pushPendingRevisions } =
  await import("../src/services/revision-sync.service.js");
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

test("equal timestamp content conflict bumps revision and pushes fresh version", async () => {
  const id = new ObjectId().toHexString();
  note(id, { updated_at: 20 });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    title: "Remote",
    markdown: "Body",
    tags: ["tag"],
    notebookId: "default",
    createdAt: new Date(10),
    updatedAt: new Date(20),
    deletedAt: null,
  });
  const before = getSyncStatus().revision;
  await pushDirtyNotes(c);
  assert.equal(getSyncStatus().revision, before + 1);
  assert.equal(c.docs.get(id).updatedAt.getTime(), 21);
  const base = new Date(20).toISOString();
  // A keystroke may arrive before the next status poll. Its old base is
  // still safe only until the next real edit.
  const saved = await updateNote(id, { title: "Later edit" }, base);
  assert.ok(saved && saved !== "conflict");
  assert.equal(await updateNote(id, { title: "Stale edit" }, base), "conflict");
  await pushDirtyNotes(c);
  assert.equal(c.docs.get(id).title, "Later edit");
});

test("a losing timestamp bump does not signal a phantom refresh", async () => {
  const id = new ObjectId().toHexString();
  note(id);
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    title: "Remote",
    markdown: "Other",
    tags: [],
    updatedAt: new Date(20),
  });
  c.beforeFindOne = () => {
    sqlite
      .prepare("UPDATE notes SET title='New local', updated_at=22 WHERE id=?")
      .run(id);
  };
  const before = getSyncStatus().revision;
  await pushDirtyNotes(c);
  assert.equal(getSyncStatus().revision, before);
  assert.equal(c.docs.get(id).title, "Remote");
  assert.equal(
    sqlite.prepare("SELECT dirty FROM notes WHERE id=?").get(id)?.dirty,
    1,
  );
});

test("index and history permission errors leave note pushes and pulls usable", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0 });
  await updateNote(id, { title: "Edited" });
  const remoteId = new ObjectId();
  const c: any = collection();
  c.docs.set(remoteId.toHexString(), {
    _id: remoteId,
    title: "Incoming",
    markdown: "Remote body",
    tags: [],
    createdAt: new Date(1),
    updatedAt: new Date(100),
    historyVersion: "retry-token",
  });
  let reads = 0;
  const denied = () => {
    throw Object.assign(new Error("denied"), { code: 13 });
  };
  const db = {
    collection: () => ({
      createIndex: denied,
      find: () => {
        reads++;
        denied();
      },
    }),
    client: { withSession: denied },
  } as unknown as Db;
  await ensureRevisionIndex(db);
  await pushDirtyNotes(c, db);
  assert.equal(c.docs.get(id).title, "Edited");
  assert.equal(c.docs.get(id).historyVersion, undefined);
  assert.equal(await pullRemoteChanges(c, db), 1);
  assert.equal(
    sqlite
      .prepare("SELECT title FROM notes WHERE id=?")
      .get(remoteId.toHexString())?.title,
    "Incoming",
  );
  await pushPendingRevisions(db);
  assert.equal(pendingRevisions(id).length, 1);
  assert.equal(
    sqlite.prepare("SELECT dirty FROM notes WHERE id=?").get(id)?.dirty,
    0,
  );
  await pullRemoteChanges(c, db);
  assert.equal(reads, 2);
});

test("standalone MongoDB keeps syncing content and retries only queued history", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0 });
  const c: any = collection();
  let attempts = 0;
  let purged = false;
  const db = {
    collection: () => ({
      deleteMany: async () => {
        purged = true;
      },
    }),
    client: {
      withSession: async () => {
        attempts++;
        throw Object.assign(new Error("standalone"), { code: 20 });
      },
    },
  } as unknown as Db;
  await updateNote(id, { title: "First" });
  await pushDirtyNotes(c, db);
  assert.equal(c.docs.get(id).title, "First");
  assert.equal(pendingRevisions(id).length, 1);
  await pushPendingRevisions(db);
  await updateNote(id, { title: "Second" });
  await pushDirtyNotes(c, db);
  assert.equal(c.docs.get(id).title, "Second");
  assert.equal(attempts, 1);
  sqlite
    .prepare(
      "UPDATE notes SET deleted=1,purge_pending=1,dirty=1,updated_at=updated_at+1 WHERE id=?",
    )
    .run(id);
  await pushDirtyNotes(c, db);
  assert.equal(c.docs.has(id), false);
  assert.ok(purged);
  assert.deepEqual(pendingRevisions(id), []);
});

test("fallback after a rejected transaction respects a newer remote version", async () => {
  const id = new ObjectId().toHexString();
  note(id, { dirty: 0 });
  await updateNote(id, { title: "New local" });
  const c: any = collection();
  c.docs.set(id, {
    _id: new ObjectId(id),
    title: "Old",
    updatedAt: new Date(20),
  });
  const db = {
    collection: () => ({}),
    client: {
      withSession: async () => {
        c.docs.set(id, {
          _id: new ObjectId(id),
          title: "Concurrent",
          updatedAt: new Date(Date.now() + 1000),
        });
        throw new Error("transaction rejected");
      },
    },
  } as unknown as Db;
  await pushDirtyNotes(c, db);
  assert.equal(c.docs.get(id).title, "Concurrent");
  assert.equal(
    sqlite.prepare("SELECT dirty FROM notes WHERE id=?").get(id)?.dirty,
    1,
  );
  assert.equal(pendingRevisions(id).length, 1);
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

test("a restored note is embedded even if it reached this device from another's Trash", async () => {
  const [id, empty] = [new ObjectId().toHexString(), new ObjectId().toHexString()];
  // The pull stores remote notes with nothing pending. This one was moved to
  // Trash before its first embedding, so Atlas has no vector either.
  note(id, { dirty: 0, deleted: 1, deleted_at: 20, embedding_pending: 0, updated_at: 20 });
  note(empty, { dirty: 0, deleted: 1, deleted_at: 20, embedding_pending: 0, updated_at: 20, markdown: "" });
  const pending = getSqlite().prepare("SELECT embedding_pending AS p FROM notes WHERE id = ?");
  await restoreNote(id);
  await restoreNote(empty);
  assert.deepEqual([pending.get(id)!.p, pending.get(empty)!.p], [1, 1]);

  // A body cleared before Trash still has its old vector to replace.
  const cleared = new ObjectId().toHexString();
  note(cleared, { deleted: 1, deleted_at: 20, embedding_pending: 1, markdown: "" });
  await restoreNote(cleared);
  assert.equal(pending.get(cleared)!.p, 1);
});

test("a restored note never keeps the embedding of its earlier text", async () => {
  const remote = collection();
  const embedded = (id: string) => (remote as any).docs.get(id)?.embedding;
  const inputs: string[] = [];
  const embed = async (text: string) => (inputs.push(text), [inputs.length]);
  for (const [title, tags, expected] of [
    ["Apples", "[]", ["Apples"]],
    ["", '["fruit"]', ["fruit"]],
    // Nothing left to embed: the old vector goes, without a provider call.
    ["", "[]", []],
  ] as const) {
    const id = new ObjectId().toHexString();
    inputs.length = 0;
    // Another device cleared the body and trashed the note before embedding
    // it again. A pull then cleared the pending flag here.
    note(id, { title, tags, markdown: "", dirty: 0, deleted: 1, deleted_at: 20, embedding_pending: 0, updated_at: 20 });
    (remote as any).docs.set(id, {
      _id: new ObjectId(id), title, markdown: "", tags: JSON.parse(tags), updatedAt: new Date(20), deletedAt: new Date(20), embedding: [99],
    });
    await restoreNote(id);
    await pushDirtyNotes(remote);
    await pushPendingEmbeddings(remote, embed);
    assert.deepEqual(inputs, expected);
    assert.deepEqual(embedded(id), expected.length ? [1] : undefined);
    assert.equal((getSqlite().prepare("SELECT embedding_pending p FROM notes WHERE id = ?").get(id) as { p: number }).p, 0);
    getSqlite().prepare("DELETE FROM notes WHERE id = ?").run(id);
  }
});

// No provider key is set here, so nothing replaces a vector that a push drops.
test("without a provider key, pushing changed text removes the outdated embedding", async () => {
  for (const change of [{ title: "New" }, { markdown: "New" }, { tags: ["new"] }]) {
    const id = new ObjectId().toHexString();
    const remote: any = collection();
    note(id);
    await pushDirtyNotes(remote);
    remote.docs.get(id).embedding = [99];
    await updateNote(id, change);
    await pushDirtyNotes(remote);
    assert.equal("embedding" in remote.docs.get(id), false, JSON.stringify(change));
    await pushPendingEmbeddings(remote);
    assert.equal("embedding" in remote.docs.get(id), false);
  }
});

test("without a provider key, pushing unchanged text keeps its embedding", async () => {
  const id = new ObjectId().toHexString();
  const remote: any = collection();
  note(id);
  await pushDirtyNotes(remote);
  remote.docs.get(id).embedding = [99];
  const pushed = async (step: string) => {
    await pushDirtyNotes(remote);
    await pushPendingEmbeddings(remote);
    assert.deepEqual(remote.docs.get(id).embedding, [99], step);
  };

  await deleteNote(id);
  await pushed("trash");
  assert.ok(remote.docs.get(id).deletedAt);
  await restoreNote(id);
  await pushed("restore");
  assert.equal(remote.docs.get(id).deletedAt, null);

  // A new remote identity queues every note for a full push and embedding.
  sqlite.exec("UPDATE notes SET dirty = 1, embedding_pending = 1, synced_version = NULL");
  await pushed("full push");
});

test("text changed just before Trash leaves no outdated embedding to restore elsewhere", async () => {
  const id = new ObjectId().toHexString();
  const remote: any = collection();
  note(id);
  await pushDirtyNotes(remote);
  remote.docs.get(id).embedding = [99];
  await updateNote(id, { markdown: "Changed" });
  await deleteNote(id);
  await pushDirtyNotes(remote);
  assert.equal("embedding" in remote.docs.get(id), false);

  // Another device without a key pulls it from Trash and restores it.
  sqlite.exec("DELETE FROM notes");
  await pullRemoteChanges(remote);
  await restoreNote(id);
  await pushDirtyNotes(remote);
  await pushPendingEmbeddings(remote);
  assert.equal(remote.docs.get(id).markdown, "Changed");
  assert.equal("embedding" in remote.docs.get(id), false);
});

test("an offline edit that replaces a version never pulled removes that version's embedding", async () => {
  const id = new ObjectId().toHexString();
  const remote: any = collection();
  note(id, { updated_at: 30 });
  remote.docs.set(id, {
    _id: new ObjectId(id), title: "Title", markdown: "Theirs", tags: ["tag"], notebookId: "default",
    createdAt: new Date(10), updatedAt: new Date(20), deletedAt: null, embedding: [99],
  });
  await pushDirtyNotes(remote);
  assert.equal(remote.docs.get(id).markdown, "Body");
  assert.equal("embedding" in remote.docs.get(id), false);
});
