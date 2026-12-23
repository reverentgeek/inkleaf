import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId, type Collection, type Db } from "mongodb";
import {
  MAX_NOTE_BYTES,
  importFingerprint,
  type LibraryExportRecord,
} from "@inkleaf/library-archive";
import { parseNoteLinks, remapNoteLinkTargets } from "@inkleaf/note-links";
import type { Note } from "../../src/types/index.js";
import { bsonSize } from "./collection.js";

// Each switch closes the singleton and reopens a separate real SQLite file.
// Only explicit sync cycles can reach the supplied collection.
async function openDevices(remote: Collection<Note>, db?: Db) {
  Object.assign(process.env, {
    MONGODB_URI: "",
    SQLITE_PATH: ":memory:",
    OPENAI_API_KEY: "",
    VOYAGE_API_KEY: "",
  });
  const { config } = await import("../../src/config.js");
  const { closeSqlite, getSqlite } = await import("../../src/db/sqlite.js");
  const notes = await import("../../src/services/notes.service.js");
  const links = await import("../../src/services/links.service.js");
  const { pushDirtyNotes, pullRemoteChanges, pushPendingEmbeddings } =
    await import("../../src/services/sync.service.js");
  const revisions = await import("../../src/services/revisions.service.js");
  const { ensureRevisionIndex, pushPendingRevisions, pendingRevisions } =
    await import("../../src/services/revision-sync.service.js");
  if (db) await ensureRevisionIndex(db);
  const dir = mkdtempSync(join(tmpdir(), "inkleaf-devices-"));
  return {
    notes,
    links,
    getSqlite,
    pushDirtyNotes,
    pushPendingEmbeddings,
    pushPendingRevisions,
    pendingRevisions,
    ...revisions,
    titles: (id: string) => revisions.listRevisions(id).map((r) => r.title),
    select: (device: string) => {
      closeSqlite();
      Object.assign(config, { sqlitePath: join(dir, device + ".db") });
      getSqlite();
    },
    sync: async () => {
      await pushDirtyNotes(remote, db);
      await pullRemoteChanges(remote, db);
      if (db) await pushPendingRevisions(db);
    },
    // Explicit revisions make ordering independent of machine and network speed.
    version: (id: string, time: number) =>
      getSqlite()
        .prepare("UPDATE notes SET updated_at = ? WHERE id = ?")
        .run(time, id),
    close: () => {
      closeSqlite();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function exerciseDevices(remote: Collection<Note>, db?: Db) {
  const devices = await openDevices(remote, db);
  const {
    notes, getSqlite, select, sync, version, titles, listRevisions, getRevision,
    captureRevision, REVISION_LIMIT, pushDirtyNotes, pushPendingRevisions, pendingRevisions,
  } = devices;
  const create = (title: string) =>
    notes.createNote({
      title,
      markdown: "Recoverable body",
      tags: ["work/test"],
      notebookId: "default",
    });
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
    devices.close();
  }
}

type Devices = Awaited<ReturnType<typeof openDevices>>;
const bound = (label: string, id: string) => `[${label}](inkleaf:note/${id})`;

/** Index this device's links and read the note's links as the panel shows them. */
async function linksOf({ links }: Devices, id: string) {
  await links.drainLinkIndex();
  const found = links.getNoteLinks(id);
  return (
    found && {
      outgoing: found.outgoing.map((o) => [
        o.label,
        o.targetId,
        o.target?.state ?? null,
        o.target?.title ?? null,
      ]),
      backlinks: found.backlinks
        .map((g) => [g.title, g.count, g.occurrences.map((o) => o.label).join()])
        .sort(),
    }
  );
}

/** Every derived link row and excerpt on this device. */
async function linkRows({ links, getSqlite }: Devices) {
  await links.drainLinkIndex();
  return getSqlite()
    .prepare("SELECT * FROM note_links ORDER BY source_id, ordinal")
    .all()
    .map((row) => ({ ...row }));
}

/**
 * Linked notes across two devices and a fresh third. Renames, trash,
 * restore and purge of a target reach every device's links and backlinks,
 * while the linking notes are never written.
 */
export async function exerciseLinkedDevices(remote: Collection<Note>, db?: Db) {
  const devices = await openDevices(remote, db);
  const { notes, select, sync, version, titles } = devices;
  const create = (title: string, markdown = "") =>
    notes.createNote({ title, markdown, tags: [], notebookId: "default" });
  const everywhere = async (check: (device: string) => Promise<void>) => {
    // Twice, so what the last device pushed reaches the first.
    for (const device of ["a", "b", "a", "b"]) {
      select(device);
      await sync();
    }
    for (const device of ["a", "b"]) {
      select(device);
      await check(device);
    }
  };
  try {
    select("a");
    const target = (await create("Old trellis", "Oak and wire"))._id;
    const other = (await create("Café 果樹園"))._id;
    const source = (
      await create("Planting log", `${bound("Trellis", target)} [[Someday]]`)
    )._id;
    const looped = `${bound("log", source)} ${bound("me", other)} ${bound("trellis", target)} ${bound("again", target)}`;
    await notes.updateNote(other, { markdown: looped });
    [target, other, source].forEach((id, i) => version(id, 10 + i));
    const sources = async () =>
      Promise.all(
        [source, other].map(async (id) => {
          const doc = (await remote.findOne({ _id: new ObjectId(id) }))!;
          return [doc.markdown, doc.updatedAt.getTime(), doc.historyVersion];
        }),
      );
    const expect = (state: string, title: string | null) => async () => {
      const log = (await linksOf(devices, source))!;
      assert.deepEqual(log.outgoing, [
        ["Trellis", target, state, title],
        ["Someday", null, null, null],
      ]);
      assert.deepEqual(log.backlinks, [["Café 果樹園", 1, "log"]]);
      if (state === "active")
        assert.deepEqual((await linksOf(devices, target))!.backlinks, [
          ["Café 果樹園", 2, "trellis,again"],
          ["Planting log", 1, "Trellis"],
        ]);
      assert.equal((await notes.getNoteById(other))!.markdown, looped);
    };
    await everywhere(expect("active", "Old trellis"));
    const written = await sources();

    // Both devices rename the target offline. The later rename wins.
    select("b");
    await notes.updateNote(target, { title: "Losing trellis" });
    version(target, 20);
    select("a");
    await notes.updateNote(target, { title: "New trellis" });
    version(target, 30);
    await everywhere(expect("active", "New trellis"));
    if (db)
      await everywhere(async () =>
        assert.deepEqual(titles(target), ["Losing trellis", "Old trellis"]),
      );

    // Trash on one device, restore on the other.
    select("b");
    await notes.deleteNote(target);
    await everywhere(expect("trashed", "New trellis"));
    select("a");
    assert.equal((await notes.restoreNote(target))?.markdown, "Oak and wire");
    await everywhere(expect("active", "New trellis"));

    // An older trash or purge made offline loses to a newer edit.
    const later = Date.now() + 60_000;
    select("b");
    await notes.deleteNote(target);
    await notes.purgeNote(target);
    select("a");
    await notes.updateNote(target, { title: "Kept trellis" });
    version(target, later);
    await sync();
    await everywhere(expect("active", "Kept trellis"));

    // None of that wrote a linking note, on Atlas or on either device.
    assert.deepEqual(await sources(), written);
    await everywhere(async () => {
      for (const [i, id] of [source, other].entries())
        assert.equal(
          Date.parse((await notes.getNoteById(id))!.updatedAt),
          written[i][1],
        );
    });

    // Both edit one source offline: the later body and its links win.
    select("a");
    await notes.updateNote(source, { markdown: `Lost ${bound("x", other)}` });
    version(source, later + 1);
    select("b");
    const won = `Won ${bound("Trellis", target)} and ${bound("café", other)}`;
    await notes.updateNote(source, { markdown: won });
    version(source, later + 2);
    await everywhere(async () => {
      assert.equal((await notes.getNoteById(source))!.markdown, won);
      assert.deepEqual((await linksOf(devices, other))!.backlinks, [
        ["Café 果樹園", 1, "me"],
        ["Planting log", 1, "café"],
      ]);
    });

    // A purge leaves a repairable missing target everywhere.
    select("a");
    await notes.deleteNote(target);
    await notes.purgeNote(target);
    const purged = async () => {
      assert.deepEqual((await linksOf(devices, source))!.outgoing, [
        ["Trellis", target, "missing", null],
        ["café", other, "active", "Café 果樹園"],
      ]);
      assert.equal(await notes.getNoteById(target), null);
      assert.deepEqual(await notes.listTrash(), []);
      if (db) assert.deepEqual(titles(target), []);
    };
    await everywhere(purged);

    select("a");
    const rows = await linkRows(devices);
    assert.equal(rows.length, 6);
    select("b");
    assert.deepEqual(await linkRows(devices), rows);
    select("fresh");
    await sync();
    await purged();
    assert.deepEqual(await linkRows(devices), rows);
  } finally {
    devices.close();
  }
}

/** Import records on the selected device, through the import service. */
async function restoreLibrary(records: LibraryExportRecord[]) {
  const service = await import("../../src/services/library-import.service.js");
  const batch = records.map((r) => ({
    ...r,
    bytes: Buffer.byteLength(r.markdown),
    sha256: createHash("sha256").update(r.markdown).digest("hex"),
  }));
  const view = await service.previewImport(
    batch.map(({ markdown, ...r }) => ({
      ...r,
      targets: [
        ...new Set(parseNoteLinks(markdown).flatMap((o) => o.targetId ?? [])),
      ],
    })),
  );
  const id = randomBytes(16).toString("hex");
  service.createImportJob({
    id,
    exportedAt: new Date().toISOString(),
    receiptSeq: view.receiptSeq,
    entries: await Promise.all(
      batch.map(async (r) => {
        const { status, local, placeholder } = view.notes.find((n) => n.id === r.id)!;
        return {
          id: r.id,
          action: "import" as const,
          fingerprint: await importFingerprint(r),
          bytes: r.bytes,
          upload: "batch" as const,
          observed: {
            status,
            localId: local?.id ?? null,
            localUpdatedAt: local?.updatedAt ?? null,
            placeholder,
          },
        };
      }),
    ),
  });
  await service.stageBatch(id, 0, batch);
  const { idMap } = await service.commitImport(id);
  return new Map(Object.entries(idMap).map(([from, to]) => [from, to.localId]));
}

/**
 * A library exported on one device and restored into another, empty one
 * that shares the database. The copies sync, get synthetic vectors and
 * arrive elsewhere with working links, and the originals stay untouched.
 */
export async function exerciseRestoredLibrary(remote: Collection<Note>, db?: Db) {
  const devices = await openDevices(remote, db);
  const { notes, select, sync, getSqlite, pushPendingEmbeddings } = devices;
  const { createExportJob, readExportPage, deleteExportJob } =
    await import("../../src/services/library-export.service.js");
  const embedded: string[] = [];
  const embed = async (text: string) => {
    embedded.push(text);
    return [text.length, 0, 1];
  };
  const doc = (id: string) => remote.findOne({ _id: new ObjectId(id) });
  try {
    select("a");
    const create = (title: string) =>
      notes.createNote({ title, markdown: "", tags: ["garden/spring"], notebookId: "default" });
    const pears = (await create("Orchard"))._id;
    const apples = (await create("Orchard"))._id;
    const binned = (await create("Compost"))._id;
    const late = (await create("Arrives later"))._id;
    await notes.updateNote(pears, { markdown: `Pears ${bound("apples", apples)} ${bound("late", late)}` });
    await notes.updateNote(apples, { markdown: `Apples ${bound("pears", pears)} ${bound("self", apples)} \`${bound("code", pears)}\`` });
    await notes.updateNote(binned, { markdown: `Heap ${bound("pears", pears)}` });
    await notes.updateNote(late, { markdown: `Late ${bound("apples", apples)}` });
    await notes.deleteNote(binned);
    await sync();
    await pushPendingEmbeddings(remote, embed);
    assert.equal(embedded.length, 3, "Trash isn't embedded");
    const job = createExportJob(true);
    const exported = readExportPage(job.id, Number(job.cursor)).notes;
    deleteExportJob(job.id);
    assert.equal(exported.length, 4);
    const originals = await Promise.all(exported.map((r) => doc(r.id)));

    // Restore all but one note into an empty profile, then join the database.
    select("restored");
    const first = exported.filter((r) => r.id !== late);
    const map = await restoreLibrary(first);
    assert.equal(map.size, 4, "the omitted target gets a placeholder");
    await sync();
    await pushPendingEmbeddings(remote, embed);
    assert.equal(embedded.length, 5, "one vector for each active copy");
    assert.equal((await notes.listNotes()).length, 5);
    for (const r of first) {
      const copy = (await doc(map.get(r.id)!))!;
      assert.equal(copy.markdown, remapNoteLinkTargets(r.markdown, map));
      assert.deepEqual([copy.title, copy.tags], [r.title, r.tags]);
      assert.equal(copy.createdAt.toISOString(), r.createdAt);
      assert.equal(copy.deletedAt?.toISOString() ?? null, r.deletedAt);
      assert.equal(Array.isArray(copy.embedding), !r.deletedAt);
    }
    assert.deepEqual(await Promise.all(exported.map((r) => doc(r.id))), originals);

    // The copies arrive on the first device, linked to each other only.
    const labels = [
      ["apples", map.get(apples)!, "active", "Orchard"],
      ["late", map.get(late)!, "missing", null],
    ];
    select("a");
    await sync();
    assert.deepEqual((await linksOf(devices, map.get(pears)!))!.outgoing, labels);
    assert.deepEqual((await linksOf(devices, pears))!.outgoing, [
      ["apples", apples, "active", "Orchard"],
      ["late", late, "active", "Arrives later"],
    ]);
    const sourceVersion = (await notes.getNoteById(map.get(pears)!))!.updatedAt;

    // Once its original is gone, importing the missing target fills its
    // placeholder. The copy that already synced then works on other devices
    // without being written.
    await notes.deleteNote(late);
    await notes.purgeNote(late);
    await sync();
    select("restored");
    await sync();
    const second = await restoreLibrary(exported.filter((r) => r.id === late));
    assert.equal(second.get(late), map.get(late));
    await sync();
    select("a");
    await sync();
    labels[1] = ["late", map.get(late)!, "active", "Arrives later"];
    assert.deepEqual((await linksOf(devices, map.get(pears)!))!.outgoing, labels);
    assert.equal((await notes.getNoteById(map.get(pears)!))!.updatedAt, sourceVersion);
    assert.equal((await notes.listTrash()).length, 2);

    // All three agree, and pulling asks for no vectors.
    const rows = await linkRows(devices);
    select("restored");
    assert.deepEqual(await linkRows(devices), rows);
    select("fresh");
    await sync();
    assert.deepEqual(await linkRows(devices), rows);
    assert.equal(
      getSqlite().prepare("SELECT COUNT(*) AS n FROM notes WHERE embedding_pending = 1").get()?.n,
      0,
    );
  } finally {
    devices.close();
  }
}

/**
 * A note at the 8 MiB cap with two snapshots of the same size. Each document
 * fits MongoDB's 16 MiB limit, but one transaction carries all three.
 */
export async function exerciseLargeNote(remote: Collection<Note>, db?: Db) {
  const devices = await openDevices(remote, db);
  const { notes, select, sync, version, titles, listRevisions, getRevision, pendingRevisions } = devices;
  const body = (mark: string) => {
    const line = `${mark} orchard pruning 果樹園 🍎 "quoted" \\ tab\t\n`;
    const text = line.repeat(Math.floor(MAX_NOTE_BYTES / Buffer.byteLength(line)));
    return text + "x".repeat(MAX_NOTE_BYTES - Buffer.byteLength(text));
  };
  // Not assert.equal: a failure would print both bodies.
  const same = (a: string | undefined, b: string) => assert.ok(a === b, "the body changed");
  try {
    select("a");
    const { _id: id } = await notes.createNote({ title: "First", markdown: body("one"), tags: [], notebookId: "default" });
    version(id, 10);
    for (const [title, mark, time] of [["Second", "two", 20], ["Third", "three", 30]] as const) {
      const note = (await notes.getNoteById(id))!;
      // An explicit replacement always keeps the version it displaces.
      const saved = await notes.updateNote(id, { title, markdown: body(mark) }, note.updatedAt, "restore");
      assert.ok(saved && saved !== "conflict");
      version(id, time);
    }
    await assert.rejects(notes.updateNote(id, { markdown: body("four") + "x" }), { name: "NoteTooLargeError" });
    assert.equal(pendingRevisions(id).length, 2);
    // The push alone, so the note and both snapshots share one transaction.
    await devices.pushDirtyNotes(remote, db);
    const stored = (await remote.findOne({ _id: new ObjectId(id) }))!;
    same(stored.markdown, body("three"));
    assert.ok(bsonSize(stored) < 16 * 1024 * 1024);
    if (db) {
      assert.deepEqual(pendingRevisions(id), [], "both snapshots left with the note");
      assert.equal(await db.collection("note_revisions").countDocuments({ noteId: new ObjectId(id) }), 2);
    }
    select("b");
    await sync();
    same((await notes.getNoteById(id))!.markdown, body("three"));
    if (db) {
      assert.deepEqual(titles(id), ["Second", "First"]);
      listRevisions(id).forEach((r, i) => same(getRevision(id, r.id)!.markdown, body(["two", "one"][i])));
    }
    // And back: a title edit on the second device keeps the whole body.
    await notes.updateNote(id, { title: "Renamed" });
    version(id, 40);
    await sync();
    select("a");
    await sync();
    const note = (await notes.getNoteById(id))!;
    assert.equal(note.title, "Renamed");
    same(note.markdown, body("three"));
  } finally {
    devices.close();
  }
}
