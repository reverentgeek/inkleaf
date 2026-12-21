import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { ObjectId } from "mongodb";
import { withAtlas } from "./atlas.js";

test("a rejected history write falls back to a guarded parent write", async () => {
  await withAtlas(async (remote, _uri, _name, db) => {
    Object.assign(process.env, {
      SQLITE_PATH: ":memory:",
      MONGODB_URI: "",
      OPENAI_API_KEY: "",
      VOYAGE_API_KEY: "",
    });
    const { createNote, updateNote } =
      await import("../../src/services/notes.service.js");
    const { pushDirtyNotes } =
      await import("../../src/services/sync.service.js");
    const { pendingRevisions, pushPendingRevisions } =
      await import("../../src/services/revision-sync.service.js");
    const { closeSqlite, getSqlite } = await import("../../src/db/sqlite.js");
    try {
      const note = await createNote({
        title: "Before",
        markdown: "Body",
        tags: [],
        notebookId: "default",
      });
      const _id = new ObjectId(note._id);
      await pushDirtyNotes(remote, db);
      await updateNote(note._id, { title: "After" });
      const [id] = pendingRevisions(note._id);
      assert.ok(id);
      // A conflicting immutable ID forces the history upsert to fail after
      // the parent update has already executed inside the transaction.
      const history = db.collection<{ _id: string; noteId: ObjectId }>(
        "note_revisions",
      );
      await history.insertOne({ _id: id, noteId: new ObjectId() });
      await pushDirtyNotes(remote, db);
      assert.equal((await remote.findOne({ _id }))?.title, "After");
      assert.equal((await remote.findOne({ _id }))?.historyVersion, undefined);
      assert.deepEqual(pendingRevisions(note._id), [id]);
      assert.equal(
        getSqlite().prepare("SELECT dirty FROM notes WHERE id=?").get(note._id)
          ?.dirty,
        0,
      );
      const timestamp = (await remote.findOne({ _id }))?.updatedAt;
      await history.deleteOne({ _id: id });
      await pushPendingRevisions(db);
      assert.equal((await remote.findOne({ _id }))?.title, "After");
      assert.equal(
        (await remote.findOne({ _id }))?.updatedAt?.getTime(),
        timestamp?.getTime(),
      );
      assert.ok((await remote.findOne({ _id }))?.historyVersion);
      assert.equal(await history.countDocuments({ noteId: _id }), 1);
      assert.deepEqual(pendingRevisions(note._id), []);
    } finally {
      closeSqlite();
    }
  });
});

test("forced sample replacement removes only the replaced notes' history", async () => {
  await withAtlas(async (notes, uri, name, db) => {
    const now = new Date();
    const { insertedId } = await notes.insertOne({
      title: "Original",
      markdown: "Body",
      tags: [],
      notebookId: "default",
      createdAt: now,
      updatedAt: now,
    });
    const history = db.collection("note_revisions");
    const other = new ObjectId();
    await history.insertMany([{ noteId: insertedId }, { noteId: other }]);
    const seed = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "scripts/seed.ts", ...args],
        {
          cwd: new URL("../../", import.meta.url),
          timeout: 30_000,
          env: {
            ...process.env,
            NODE_ENV: "test",
            MONGODB_URI: uri,
            MONGODB_DB: name,
            SEED_FORCE: "",
            VOYAGE_API_KEY: "",
            OPENAI_API_KEY: "",
          },
        },
      );
    await assert.rejects(seed(), /Refusing to seed/);
    assert.equal(await history.countDocuments(), 2);
    await seed("--force");
    assert.equal(await notes.countDocuments({ _id: insertedId }), 0);
    assert.equal(await history.countDocuments({ noteId: insertedId }), 0);
    assert.equal(await history.countDocuments({ noteId: other }), 1);
  });
});
