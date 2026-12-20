import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Collection } from "mongodb";
import type { Note } from "../../src/types/index.js";

// Each switch closes the singleton and reopens a separate real SQLite file.
// Only explicit sync cycles can reach the supplied collection.
export async function exerciseDevices(remote: Collection<Note>) {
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
  const dir = mkdtempSync(join(tmpdir(), "inkleaf-devices-"));
  const select = (device: string) => {
    closeSqlite();
    Object.assign(config, { sqlitePath: join(dir, device + ".db") });
    getSqlite();
  };
  const sync = async () => {
    await pushDirtyNotes(remote);
    await pullRemoteChanges(remote);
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
    await notes.deleteNote(trash._id);

    select("a");
    await notes.updateNote(id, { title: "Newer edit" });
    version(id, 30);
    await sync();
    select("b");
    await sync();
    assert.equal((await notes.getNoteById(id))?.title, "Newer edit");

    select("a");
    await sync();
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

    select("fresh");
    await sync();
    assert.deepEqual((await notes.listNotes()).map((n) => n.title).sort(), [
      "Late arrival",
      "Newer edit",
    ]);
    assert.deepEqual(await notes.listTrash(), []);
  } finally {
    closeSqlite();
    rmSync(dir, { recursive: true, force: true });
  }
}
