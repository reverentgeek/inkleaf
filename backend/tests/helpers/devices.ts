import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId, type Collection, type Db } from "mongodb";
import type { Note } from "../../src/types/index.js";

// Each switch closes the singleton and reopens a separate real SQLite file.
// Only explicit sync cycles can reach the supplied collection.
export async function exerciseDevices(remote: Collection<Note>, db?: Db) {
  Object.assign(process.env, {
    MONGODB_URI: "",
    SQLITE_PATH: ":memory:",
    OPENAI_API_KEY: "",
    VOYAGE_API_KEY: "",
  });
  const { config } = await import("../../src/config.js");
  const { closeSqlite, getSqlite } = await import("../../src/db/sqlite.js");
  const notes = await import("../../src/services/notes.service.js");
  const { pushDirtyNotes, pullRemoteChanges } =
    await import("../../src/services/sync.service.js");
  const { listRevisions, getRevision, captureRevision, REVISION_LIMIT } =
    await import("../../src/services/revisions.service.js");
  const { ensureRevisionIndex, pushPendingRevisions, pendingRevisions } =
    await import("../../src/services/revision-sync.service.js");
  if (db) await ensureRevisionIndex(db);
  const titles = (id: string) => listRevisions(id).map((r) => r.title);
  const dir = mkdtempSync(join(tmpdir(), "inkleaf-devices-"));
  const select = (device: string) => {
    closeSqlite();
    Object.assign(config, { sqlitePath: join(dir, device + ".db") });
    getSqlite();
  };
  const sync = async () => {
    await pushDirtyNotes(remote, db);
    await pullRemoteChanges(remote, db);
    if (db) await pushPendingRevisions(db);
  };
  const create = (title: string) =>
    notes.createNote({
      title,
      markdown: "Recoverable body",
      tags: ["work/test"],
      notebookId: "default",
    });
  // Explicit revisions make ordering independent of machine and network speed.
  const version = (id: string, time: number) =>
    getSqlite()
      .prepare("UPDATE notes SET updated_at = ? WHERE id = ?")
      .run(time, id);
  try {
    select("a");
    const { _id: id } = await create("Original");
    version(id, 10);
    await sync();
    select("b");
    await sync();
    assert.equal((await notes.getNoteById(id))?.title, "Original");
    await notes.updateNote(id, { title: "Older offline edit" });
    version(id, 20);
    const late = await create("Late arrival");
    version(late._id, 15);
    const trash = await create("Trashed before first sync");
    await notes.updateNote(trash._id, { title: "Trash with history" });
    await notes.deleteNote(trash._id);

    select("a");
    await notes.updateNote(id, { title: "Newer edit" });
    version(id, 30);
    await sync();
    select("b");
    await sync();
    assert.equal((await notes.getNoteById(id))?.title, "Newer edit");

    assert.deepEqual(titles(id), ["Older offline edit", "Original"]);
    select("a");
    await sync();
    if (db) {
      assert.deepEqual(titles(id), ["Older offline edit", "Original"]);
      assert.deepEqual(titles(trash._id), ["Trashed before first sync"]);
    }
    assert.equal((await notes.getNoteById(late._id))?.title, "Late arrival");
    assert.equal((await notes.listTrash())[0]?.markdown, "Recoverable body");
    assert.deepEqual((await notes.restoreNote(trash._id))?.tags, ["work/test"]);
    await sync();
    select("b");
    await sync();
    assert.equal(
      (await notes.getNoteById(trash._id))?.markdown,
      "Recoverable body",
    );
    await notes.deleteNote(trash._id);
    await sync();
    select("a");
    await sync();
    assert.equal((await notes.listTrash())[0]?._id, trash._id);
    assert.ok(await notes.purgeNote(trash._id));
    await sync();
    select("b");
    await sync();
    assert.deepEqual(await notes.listTrash(), []);
    assert.deepEqual(titles(trash._id), []);
    if (db) {
      assert.equal(
        await db
          .collection("note_revisions")
          .countDocuments({ noteId: new ObjectId(trash._id) }),
        0,
      );
    }
    select("fresh");
    await sync();
    assert.deepEqual((await notes.listNotes()).map((n) => n.title).sort(), [
      "Late arrival",
      "Newer edit",
    ]);
    assert.deepEqual(await notes.listTrash(), []);
    if (db) {
      // A fresh installation receives history without first editing the note.
      assert.deepEqual(titles(id), ["Older offline edit", "Original"]);
      const [loser] = listRevisions(id);
      assert.deepEqual(JSON.parse(getRevision(id, loser.id)!.tags), [
        "work/test",
      ]);
      const copy = await notes.restoreRevision(id, loser.id, "copy");
      assert.ok(copy && copy !== "conflict");
      assert.equal(copy.title, "Older offline edit");
      await sync();
      await sync();
      assert.equal(
        await db
          .collection("note_revisions")
          .countDocuments({ noteId: new ObjectId(id) }),
        2,
      );

      // B's newer offline write reaches Atlas before it has seen A's version.
      select("a");
      await notes.updateNote(id, { title: "Unseen change" });
      version(id, 40);
      await sync();
      select("b");
      await notes.updateNote(id, { title: "Offline winner" });
      version(id, 50);
      await sync();
      select("fresh");
      await sync();
      assert.equal((await notes.getNoteById(id))?.title, "Offline winner");
      assert.deepEqual(titles(id), [
        "Unseen change",
        "Newer edit",
        "Older offline edit",
        "Original",
      ]);

      // Upload a full offline backlog without tying the note to one large transaction.
      const row = getSqlite()
        .prepare("SELECT * FROM notes WHERE id=?")
        .get(id) as unknown as import("../../src/db/sqlite.js").NoteRow;
      const body = "x".repeat(400 * 1024); // more than 19 MiB when queued together
      for (let i = 0; i < REVISION_LIMIT; i++) {
        captureRevision(
          {
            ...row,
            title: "saved " + i,
            markdown: body,
            updated_at: row.updated_at + i + 1,
          },
          "sync",
        );
      }
      // A dirty parent push also drains only the newest small batch.
      await notes.updateNote(id, { title: "Backlog parent" });
      const pendingCount = () => pendingRevisions(id).length;
      await pushDirtyNotes(remote, db);
      const history = db.collection("note_revisions");
      const noteId = new ObjectId(id);
      assert.equal(
        (await remote.findOne({ _id: noteId }))?.title,
        "Backlog parent",
      );
      assert.equal(
        getSqlite().prepare("SELECT dirty FROM notes WHERE id=?").get(id)
          ?.dirty,
        0,
      );
      assert.equal(pendingCount(), REVISION_LIMIT - 2);
      const recent = await history
        .find({ noteId, title: /^saved / })
        .sort({ updatedAt: -1 })
        .toArray();
      assert.deepEqual(
        recent.map((r) => r.title),
        ["saved 49", "saved 48"],
      );
      for (let left = pendingCount(); left > 0; left -= 2) {
        await pushPendingRevisions(db);
        assert.equal(pendingCount(), Math.max(0, left - 2));
      }
      assert.equal(
        await db
          .collection("note_revisions")
          .countDocuments({ noteId: new ObjectId(id) }),
        REVISION_LIMIT,
      );
      select("a");
      await sync();
      assert.equal(titles(id).length, REVISION_LIMIT);
      assert.equal(titles(id).at(-1), "saved 0");
    }
  } finally {
    closeSqlite();
    rmSync(dir, { recursive: true, force: true });
  }
}
