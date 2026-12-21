import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { ObjectId } from "mongodb";
import {
  NOTE_LINK_PARSER_VERSION,
  parseNoteLinks,
  remapNoteLinkTargets,
} from "@inkleaf/note-links";
import {
  ORCHARD_APPLES,
  ORCHARD_PEARS,
  PLANTING_LOG,
  orchardLibrary,
} from "@inkleaf/note-links/fixtures";
import { collection } from "./helpers/collection.js";
import { SCHEMA_1_8_0 } from "./helpers/schema-1.8.0.js";

Object.assign(process.env, {
  NODE_ENV: "test",
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  OPENAI_API_KEY: "",
  VOYAGE_API_KEY: "",
});
const { config } = await import("../src/config.js");
const { closeSqlite, getSqlite } = await import("../src/db/sqlite.js");
const notes = await import("../src/services/notes.service.js");
const links = await import("../src/services/links.service.js");
const { pullRemoteChanges, pushDirtyNotes } =
  await import("../src/services/sync.service.js");
const { listRevisions } = await import("../src/services/revisions.service.js");
const { app } = await import("../src/app.js");

const dir = mkdtempSync(join(tmpdir(), "inkleaf-links-"));
after(() => {
  closeSqlite();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => links.setLinkParser(null));

let stores = 0;
function open(name = `store-${++stores}`) {
  closeSqlite();
  Object.assign(config, { sqlitePath: join(dir, name + ".db") });
  return getSqlite();
}

// The plan's fixture plus a cycle, self-links, repeated links, a target that
// arrives after its source, a missing ID, CRLF and an astral character.
const CYCLE = "507f1f77bcf86cd799439014";
const LATE = "507f1f77bcf86cd799439015";
const MISSING = "0123456789abcdef01234567";
const library = [
  ...orchardLibrary,
  {
    id: CYCLE,
    title: "Cycle",
    markdown: [
      "# Cycle",
      "",
      `Self: [here](inkleaf:note/${CYCLE}) and [again](inkleaf:note/${CYCLE}).`,
      `Next: [Late](inkleaf:note/${LATE}) 🍎 then [[Planting log]] and [log](inkleaf:note/${PLANTING_LOG})`,
    ].join("\n"),
  },
  {
    id: LATE,
    title: "Late",
    markdown: `Back to [Cycle](inkleaf:note/${CYCLE}).\r\nMissing: [gone](inkleaf:note/${MISSING})\r\n[[Orchard]] [[Orchard]]`,
  },
];

type Edge = [string, number, string | null, string, number, number];
function expectedEdges(map: (id: string) => string = (id) => id): Edge[] {
  return library
    .flatMap((note) =>
      parseNoteLinks(note.markdown).map((o): Edge => [
        map(note.id),
        o.ordinal,
        o.targetId,
        o.label,
        o.start,
        o.end,
      ]),
    )
    .sort(compareEdges);
}
function compareEdges(a: Edge, b: Edge) {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1];
}
function edges(map: (id: string | null) => string | null = (id) => id): Edge[] {
  return (
    getSqlite()
      .prepare(
        "SELECT source_id, ordinal, target_id, label, start_offset, end_offset FROM note_links",
      )
      .all() as unknown as {
      source_id: string;
      ordinal: number;
      target_id: string | null;
      label: string;
      start_offset: number;
      end_offset: number;
    }[]
  )
    .map((r): Edge => [
      map(r.source_id)!,
      r.ordinal,
      map(r.target_id),
      r.label,
      r.start_offset,
      r.end_offset,
    ])
    .sort(compareEdges);
}
// Every stored column, including the excerpts.
const linkRows = () =>
  getSqlite()
    .prepare("SELECT * FROM note_links ORDER BY source_id, ordinal")
    .all()
    .map((row) => ({ ...row }));
const state = (id: string) =>
  getSqlite()
    .prepare("SELECT * FROM link_index_state WHERE source_id = ?")
    .get(id) as unknown as {
    pending: number;
    generation: number;
    indexed_version: number | null;
    parser_version: number | null;
    attempts: number;
    retry_at: number | null;
    last_error: string | null;
  };
const noteRows = () =>
  getSqlite().prepare("SELECT * FROM notes ORDER BY id").all();
const pendingCount = () =>
  (
    getSqlite()
      .prepare("SELECT COUNT(*) AS c FROM link_index_state WHERE pending = 1")
      .get() as { c: number }
  ).c;
const inline = async (markdown: string) =>
  parseNoteLinks(markdown).map((o) => ({
    ordinal: o.ordinal,
    targetId: o.targetId,
    label: o.label,
    start: o.start,
    end: o.end,
  }));

function remoteDoc(note: (typeof library)[number], updatedAt = 100) {
  return {
    _id: new ObjectId(note.id),
    title: note.title,
    markdown: note.markdown,
    tags: [],
    notebookId: "default",
    createdAt: new Date(10),
    updatedAt: new Date(updatedAt),
    deletedAt: null,
  };
}
type FakeRemote = ReturnType<typeof collection> & {
  docs: Map<string, ReturnType<typeof remoteDoc>>;
};

// A store as 1.8.0 left it, written with the 1.8.0 schema only.
function legacyStore(name: string, rows = library) {
  const path = join(dir, name + ".db");
  const legacy = new DatabaseSync(path);
  legacy.exec(SCHEMA_1_8_0);
  const insert = legacy.prepare(
    `INSERT INTO notes (id, title, markdown, tags, created_at, updated_at, deleted, deleted_at, purge_pending, dirty, embedding_pending)
     VALUES (?, ?, ?, '[]', 10, ?, ?, ?, ?, ?, ?)`,
  );
  rows.forEach((note, i) =>
    insert.run(
      note.id,
      note.title,
      note.markdown,
      100 + i,
      note.id === CYCLE ? 1 : 0,
      note.id === CYCLE ? 150 : null,
      0,
      i % 2,
      1 - (i % 2),
    ),
  );
  legacy
    .prepare(
      `INSERT INTO note_revisions (id, note_id, updated_at, captured_at, source, title, markdown, tags, notebook_id)
       VALUES ('r1', ?, 50, 60, 'edit', 'Old', 'old body', '[]', 'default')`,
    )
    .run(PLANTING_LOG);
  legacy.close();
  closeSqlite();
  Object.assign(config, { sqlitePath: path });
  return path;
}

test("migration enqueues every 1.8.0 note once, including trash, and changes no note", async () => {
  legacyStore("legacy-twice");
  const before = new DatabaseSync(config.sqlitePath);
  const legacyNotes = before.prepare("SELECT * FROM notes ORDER BY id").all();
  before.close();

  getSqlite();
  assert.deepEqual(noteRows(), legacyNotes);
  assert.equal(pendingCount(), library.length);
  assert.equal(state(CYCLE).pending, 1, "trashed notes are indexed too");

  await links.drainLinkIndex();
  assert.deepEqual(edges(), expectedEdges());
  assert.equal(pendingCount(), 0);
  // Index maintenance never bumps timestamps, flags, revisions or FTS.
  assert.deepEqual(noteRows(), legacyNotes);
  assert.deepEqual(
    listRevisions(PLANTING_LOG).map((r) => r.id),
    ["r1"],
  );
  const indexed = getSqlite()
    .prepare("SELECT * FROM link_index_state ORDER BY source_id")
    .all();

  // A second migration and startup check find nothing to do.
  closeSqlite();
  getSqlite();
  assert.deepEqual(links.recoverLinkIndex(), {
    missingTriggers: [],
    enqueued: 0,
    removedOrphans: 0,
  });
  assert.deepEqual(
    getSqlite()
      .prepare("SELECT * FROM link_index_state ORDER BY source_id")
      .all(),
    indexed,
  );
  assert.deepEqual(edges(), expectedEdges());
  assert.deepEqual(noteRows(), legacyNotes);
});

test("an older build sharing the store keeps working and its edits are detected", async () => {
  legacyStore("legacy-shared");
  getSqlite();
  await links.drainLinkIndex();
  closeSqlite();

  // 1.8.0 runs its own schema against the migrated store and edits a note.
  // The triggers live in the database, so the edit is queued immediately.
  const older = new DatabaseSync(config.sqlitePath);
  older.exec(SCHEMA_1_8_0);
  older
    .prepare(
      "UPDATE notes SET markdown = ?, updated_at = 500, dirty = 1 WHERE id = ?",
    )
    .run(`Now [[Elsewhere]] and [A](inkleaf:note/${ORCHARD_APPLES})`, LATE);
  // A copy restored without the triggers (or edited by a tool that dropped
  // them) is detected by comparing the indexed version on restart.
  older.exec(
    "DROP TRIGGER note_links_enqueue_insert; DROP TRIGGER note_links_enqueue_update; DROP TRIGGER note_links_follow_version;",
  );
  older
    .prepare("UPDATE notes SET markdown = ?, updated_at = 600 WHERE id = ?")
    .run(`Only [P](inkleaf:note/${ORCHARD_PEARS})`, PLANTING_LOG);
  older.close();

  getSqlite();
  assert.equal(state(LATE).pending, 1);
  assert.equal(
    state(PLANTING_LOG).pending,
    0,
    "the triggerless edit is not queued yet",
  );
  const report = links.recoverLinkIndex();
  assert.deepEqual(
    report.missingTriggers,
    [],
    "opening recreates the triggers",
  );
  assert.equal(report.enqueued, 1);
  await links.drainLinkIndex();
  const bySource = (id: string) => edges().filter((e) => e[0] === id);
  assert.deepEqual(
    bySource(LATE).map((e) => [e[2], e[3]]),
    [
      [null, "Elsewhere"],
      [ORCHARD_APPLES, "A"],
    ],
  );
  assert.deepEqual(
    bySource(PLANTING_LOG).map((e) => e[2]),
    [ORCHARD_PEARS],
  );
  assert.equal(state(PLANTING_LOG).indexed_version, 600);
});

test("local writes, revision restores and rebuilds produce the fixture's edges", async () => {
  open();
  const created = new Map<string, string>();
  for (const note of library) {
    const saved = await notes.createNote({
      title: note.title,
      markdown: "",
      tags: [],
      notebookId: "default",
    });
    created.set(note.id, saved._id);
  }
  const back = new Map([...created].map(([a, b]) => [b, a]));
  for (const note of library) {
    await notes.updateNote(created.get(note.id)!, {
      markdown: remapNoteLinkTargets(note.markdown, created),
    });
  }
  await links.drainLinkIndex();
  const unmap = (id: string | null) => (id ? (back.get(id) ?? id) : id);
  assert.deepEqual(edges(unmap), expectedEdges());

  // Replacing with an older revision and restoring as a copy both reindex.
  const log = created.get(PLANTING_LOG)!;
  const saved = (await notes.getNoteById(log))!;
  const replaced = await notes.updateNote(
    log,
    { markdown: "No links now" },
    saved.updatedAt,
    "restore",
  );
  assert.ok(replaced && replaced !== "conflict");
  await links.drainLinkIndex();
  assert.equal(edges().filter((e) => e[0] === log).length, 0);
  const revision = listRevisions(log)[0];
  const restored = await notes.restoreRevision(
    log,
    revision.id,
    "replace",
    replaced.updatedAt,
  );
  assert.ok(restored && restored !== "conflict");
  const copy = await notes.restoreRevision(log, revision.id, "copy");
  assert.ok(copy && copy !== "conflict");
  await links.drainLinkIndex();
  assert.deepEqual(
    edges(unmap),
    [
      ...expectedEdges(),
      ...expectedEdges()
        .filter((e) => e[0] === PLANTING_LOG)
        .map((e): Edge => [copy._id, e[1], e[2], e[3], e[4], e[5]]),
    ].sort(compareEdges),
  );

  // A full rebuild matches incremental maintenance exactly.
  const incremental = linkRows();
  assert.ok(incremental.every((row) => row.context_text !== null));
  assert.equal(links.rebuildLinkIndex(), library.length + 1);
  assert.equal(pendingCount(), library.length + 1);
  await links.drainLinkIndex();
  assert.deepEqual(linkRows(), incremental);

  // So does a parser upgrade detected on startup.
  getSqlite().exec("UPDATE link_index_state SET parser_version = 0");
  assert.equal(links.recoverLinkIndex().enqueued, library.length + 1);
  await links.drainLinkIndex();
  assert.deepEqual(linkRows(), incremental);
  assert.equal(state(log).parser_version, NOTE_LINK_PARSER_VERSION);

  // And a change to the stored format, such as excerpts.
  getSqlite().exec(
    "UPDATE link_index_state SET format_version = 0 WHERE source_id = '" +
      log +
      "'",
  );
  assert.equal(links.recoverLinkIndex().enqueued, 1);
  await links.drainLinkIndex();
  assert.deepEqual(linkRows(), incremental);
  assert.equal(
    (state(log) as { format_version?: number }).format_version,
    links.LINK_INDEX_FORMAT_VERSION,
  );
});

test("a remote pull indexes sources whose targets arrive later", async () => {
  open();
  const remote = collection() as FakeRemote;
  const byId = new Map(library.map((n) => [n.id, n]));
  for (const id of [PLANTING_LOG, CYCLE])
    remote.docs.set(id, remoteDoc(byId.get(id)!));
  await pullRemoteChanges(remote);
  await links.drainLinkIndex();
  const outgoing = (id: string) =>
    links
      .getNoteLinks(id)!
      .outgoing.map((o) => [o.targetId, o.target?.state ?? null]);
  assert.deepEqual(outgoing(CYCLE), [
    [CYCLE, "active"],
    [CYCLE, "active"],
    [LATE, "missing"],
    [null, null],
    [PLANTING_LOG, "active"],
  ]);
  const generation = state(CYCLE).generation;

  for (const note of library)
    if (!remote.docs.has(note.id)) remote.docs.set(note.id, remoteDoc(note));
  await pullRemoteChanges(remote);
  assert.equal(pendingCount(), 3, "only the new notes are queued");
  await links.drainLinkIndex();
  assert.deepEqual(edges(), expectedEdges());
  // The arriving target needed a join, not a reparse of its source.
  assert.equal(state(CYCLE).generation, generation);
  assert.equal(outgoing(CYCLE)[2][1], "active");
  assert.deepEqual(
    links.getNoteLinks(LATE)!.backlinks.map((g) => [g.sourceId, g.count]),
    [[CYCLE, 1]],
  );
  // Repeated links count one source and every occurrence.
  const cycle = links.getNoteLinks(CYCLE)!;
  assert.deepEqual(
    cycle.backlinks.map((g) => [g.sourceId, g.count, g.occurrences.length]),
    [
      [CYCLE, 2, 2], // equal versions sort by ID
      [LATE, 1, 1],
    ],
  );
  assert.equal(cycle.backlinkCount, 2);
  assert.equal(cycle.backlinkOccurrenceCount, 3);
  // A newer remote body replaces the occurrences; a removed note cascades.
  remote.docs.set(LATE, { ...remoteDoc(library[4], 200), markdown: "Plain" });
  remote.docs.delete(ORCHARD_APPLES);
  await pullRemoteChanges(remote);
  await links.drainLinkIndex();
  assert.deepEqual(
    edges(),
    expectedEdges().filter((e) => e[0] !== LATE && e[0] !== ORCHARD_APPLES),
  );
});

test("an interrupted backfill resumes after restart", async () => {
  legacyStore("legacy-interrupted");
  getSqlite();
  assert.equal(await links.drainLinkIndex({ limit: 2 }), 2);
  assert.equal(pendingCount(), library.length - 2);
  closeSqlite(); // crash before the backfill finished
  getSqlite();
  assert.equal(links.recoverLinkIndex().enqueued, 0);
  assert.equal(pendingCount(), library.length - 2);
  await links.drainLinkIndex();
  assert.deepEqual(edges(), expectedEdges());
});

test("an empty device converges on the same edges after sync", async () => {
  const remote = collection() as FakeRemote;
  open("device-a");
  const created = new Map<string, string>();
  for (const note of library)
    created.set(
      note.id,
      (
        await notes.createNote({
          title: note.title,
          markdown: "",
          tags: [],
          notebookId: "default",
        })
      )._id,
    );
  for (const note of library)
    await notes.updateNote(created.get(note.id)!, {
      markdown: remapNoteLinkTargets(note.markdown, created),
    });
  await notes.deleteNote(created.get(CYCLE)!);
  await pushDirtyNotes(remote);
  await links.drainLinkIndex();
  const deviceA = edges();
  assert.equal(deviceA.length, expectedEdges().length);

  open("device-b");
  await pullRemoteChanges(remote);
  await links.drainLinkIndex();
  assert.deepEqual(edges(), deviceA);
  open("device-a");
  const excerptsA = linkRows();
  open("device-b");
  assert.deepEqual(linkRows(), excerptsA);
  // The trashed source is indexed but hidden from its targets' backlinks.
  assert.deepEqual(
    links.getNoteLinks(created.get(LATE)!)!.backlinks.map((g) => g.sourceId),
    [],
  );
  assert.equal(links.getNoteLinks(created.get(CYCLE)!), null);
});

test("renames, trash, restore and purge need only a fresh join", async () => {
  open();
  const target = await notes.createNote({
    title: "Target",
    markdown: "",
    tags: [],
    notebookId: "default",
  });
  const source = await notes.createNote({
    title: "Source",
    markdown: `[T](inkleaf:note/${target._id}) and [[Unbound]]`,
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  const before = state(source._id);
  const outgoing = () => links.getNoteLinks(source._id)!.outgoing[0].target;
  const unresolved = (s: "all" | "trashed" | "missing" | "unbound" = "all") =>
    links
      .listUnresolved(s, 50, 0)
      .items.flatMap((g) => g.occurrences.map((o) => [g.source.id, o.reason]));

  await notes.updateNote(target._id, { title: "Renamed" });
  assert.equal(outgoing()?.title, "Renamed");

  await notes.deleteNote(target._id);
  assert.equal(outgoing()?.state, "trashed");
  assert.deepEqual(unresolved(), [
    [source._id, "trashed"],
    [source._id, "unbound"],
  ]);
  assert.equal(links.getNoteLinks(target._id), null);
  await notes.restoreNote(target._id);
  assert.equal(outgoing()?.state, "active");
  assert.deepEqual(unresolved(), [[source._id, "unbound"]]);

  // A trashed source disappears from backlinks and unresolved lists.
  await notes.deleteNote(source._id);
  assert.deepEqual(links.getNoteLinks(target._id)!.backlinks, []);
  assert.deepEqual(unresolved(), []);
  await notes.restoreNote(source._id);
  assert.equal(links.getNoteLinks(target._id)!.backlinkCount, 1);

  // Purging the target leaves a repairable missing ID.
  await notes.deleteNote(target._id);
  await notes.purgeNote(target._id);
  assert.equal(outgoing()?.state, "missing");
  getSqlite().prepare("DELETE FROM notes WHERE id = ?").run(target._id);
  assert.deepEqual(outgoing(), {
    id: target._id,
    state: "missing",
    title: null,
    updatedAt: null,
  });
  assert.deepEqual(unresolved("missing"), [[source._id, "missing"]]);

  // None of these flag-only writes queued work or reparsed the source.
  const after = state(source._id);
  assert.equal(after.generation, before.generation);
  assert.equal(after.pending, 0);
  const sourceRow = getSqlite()
    .prepare("SELECT updated_at FROM notes WHERE id = ?")
    .get(source._id) as { updated_at: number };
  assert.equal(
    after.indexed_version,
    sourceRow.updated_at,
    "the version follows timestamp-only writes",
  );
  assert.deepEqual(links.recoverLinkIndex().enqueued, 0);

  // Purging a source removes its rows and state.
  await notes.deleteNote(source._id);
  await notes.purgeNote(source._id);
  assert.deepEqual(unresolved(), [], "pending purges are hidden");
  getSqlite().prepare("DELETE FROM notes WHERE id = ?").run(source._id);
  assert.equal(edges().length, 0);
  assert.equal(state(source._id), undefined);
});

test("a write during parsing leaves the newer body queued", async () => {
  open();
  const a = await notes.createNote({
    title: "A",
    markdown: "",
    tags: [],
    notebookId: "default",
  });
  const b = await notes.createNote({
    title: "B",
    markdown: "",
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  const x = await notes.createNote({
    title: "X",
    markdown: `[A](inkleaf:note/${a._id})`,
    tags: [],
    notebookId: "default",
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  links.setLinkParser(async (markdown) => {
    if (++calls === 1) await gate;
    return inline(markdown);
  });
  const draining = links.drainLinkIndex();
  while (calls === 0) await new Promise((resolve) => setImmediate(resolve));

  // Saving completes while the parse is still held at the gate.
  const saved = await notes.updateNote(x._id, {
    markdown: `[B](inkleaf:note/${b._id})`,
  });
  assert.ok(saved && saved !== "conflict");
  assert.equal(calls, 1);
  release();
  await draining;
  assert.equal(
    calls,
    2,
    "the stale result was discarded and the new body parsed",
  );
  assert.deepEqual(
    edges().map((e) => e[2]),
    [b._id],
  );
  assert.equal(state(x._id).pending, 0);

  // A timestamp-only bump while parsing still commits the same body.
  await notes.updateNote(x._id, {
    markdown: `[A](inkleaf:note/${a._id}) again`,
  });
  let bump!: () => void;
  const bumped = new Promise<void>((resolve) => (bump = resolve));
  links.setLinkParser(async (markdown) => {
    await bumped;
    return inline(markdown);
  });
  const second = links.drainLinkIndex();
  await new Promise((resolve) => setImmediate(resolve));
  await notes.deleteNote(x._id);
  bump();
  await second;
  const row = getSqlite()
    .prepare("SELECT updated_at FROM notes WHERE id = ?")
    .get(x._id) as { updated_at: number };
  assert.equal(state(x._id).pending, 0);
  assert.equal(state(x._id).indexed_version, row.updated_at);
  assert.deepEqual(
    edges().map((e) => e[2]),
    [a._id],
  );
});

test("saving and sync behave the same while indexing fails", async () => {
  open();
  const failures: string[] = [];
  links.setLinkParser(async (markdown) => {
    failures.push(markdown);
    throw new links.LinkIndexError("parse-error");
  });
  const remote = collection() as FakeRemote;
  const a = await notes.createNote({
    title: "A",
    markdown: "plain",
    tags: ["t"],
    notebookId: "default",
  });
  const b = await notes.createNote({
    title: "B",
    markdown: `[A](inkleaf:note/${a._id})`,
    tags: [],
    notebookId: "default",
  });
  const updated = await notes.updateNote(b._id, {
    markdown: `[[A]] and [A](inkleaf:note/${a._id})`,
  });
  assert.ok(updated && updated !== "conflict");
  const beforeDrain = noteRows();
  await links.drainLinkIndex();
  assert.equal(failures.length, 1, "a failed source waits instead of spinning");
  assert.deepEqual(noteRows(), beforeDrain);
  const failed = state(b._id);
  assert.equal(failed.pending, 1);
  assert.equal(failed.attempts, 1);
  assert.equal(failed.last_error, "parse-error");
  assert.ok(failed.retry_at! > Date.now());
  assert.equal(
    state(a._id).pending,
    0,
    "bodies without link syntax skip the parser",
  );
  assert.equal(links.getNoteLinks(b._id)!.index.state, "failed");
  assert.equal((await notes.getNoteById(b._id))?.markdown, updated.markdown);

  await pushDirtyNotes(remote);
  assert.deepEqual(
    getSqlite()
      .prepare("SELECT id, dirty, updated_at FROM notes ORDER BY id")
      .all()
      .map((r) => ({ ...r })),
    beforeDrain.map((r: any) => ({
      id: r.id,
      dirty: 0,
      updated_at: r.updated_at,
    })),
  );
  assert.equal(remote.docs.get(b._id)?.markdown, updated.markdown);

  open();
  await pullRemoteChanges(remote);
  await links.drainLinkIndex();
  assert.equal((await notes.getNoteById(b._id))?.markdown, updated.markdown);
  assert.equal(state(b._id).attempts, 1);

  // Once the parser works again and the delay passes, the source catches up.
  links.setLinkParser(null);
  getSqlite().exec("UPDATE link_index_state SET retry_at = 0");
  await links.drainLinkIndex();
  assert.deepEqual(
    edges().map((e) => [e[2], e[3]]),
    [
      [null, "A"],
      [a._id, "A"],
    ],
  );
  assert.equal(links.getNoteLinks(b._id)!.index.state, "current");
});

test("parsing runs off the main thread and a stuck parse times out", async () => {
  // Hundreds of milliseconds of synchronous parsing for micromark, and a
  // paragraph five times longer that takes over ten seconds.
  const giant = "word [[T]] lorem ipsum ".repeat(9000);
  const stuckBody = giant.repeat(5);
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const slow = new links.ParseWorker(60_000);
  const quick = new links.ParseWorker(250);
  try {
    open();
    let settled = false;
    const parsing = slow.parse(giant).finally(() => (settled = true));
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(settled, false, "Express answered while the parse ran");
    assert.equal((await parsing).length, 9000);

    const error = await quick.parse(stuckBody).catch((e: unknown) => e);
    assert.ok(error instanceof links.LinkIndexError);
    assert.equal(error.code, "timeout");
    // A fresh worker replaces the stuck one.
    assert.deepEqual(
      (await quick.parse(`[x](inkleaf:note/${ORCHARD_APPLES})`)).map(
        (o) => o.targetId,
      ),
      [ORCHARD_APPLES],
    );
  } finally {
    slow.terminate();
    quick.terminate();
    server.close();
  }
});

test("the links API validates input and reports index status", async () => {
  open();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const get = (path: string) => fetch(`http://127.0.0.1:${port}/api${path}`);
  try {
    const target = await notes.createNote({
      title: "Target",
      markdown: "",
      tags: [],
      notebookId: "default",
    });
    for (let i = 0; i < 3; i++)
      await notes.createNote({
        title: `Source ${i}`,
        markdown: `Line one\n\nSee [T](inkleaf:note/${target._id}) and [[Ghost ${i}]] here`,
        tags: [],
        notebookId: "default",
      });

    const pending = await (await get(`/notes/${target._id}/links`)).json();
    assert.equal(pending.index.state, "pending");
    await links.drainLinkIndex();

    for (const bad of ["xyz", "zz".repeat(12), "1".repeat(25)])
      assert.equal((await get(`/notes/${bad}/links`)).status, 400);
    assert.equal((await get(`/notes/${MISSING}/links`)).status, 404);
    const body = await (
      await get(`/notes/${target._id.toUpperCase()}/links`)
    ).json();
    assert.equal(body.noteId, target._id);
    assert.equal(body.index.state, "current");
    assert.equal(typeof body.index.revision, "number");
    assert.equal(body.backlinkCount, 3);
    assert.equal(body.backlinkOccurrenceCount, 3);
    assert.equal(body.backlinkNextOffset, null);
    const context = body.backlinks[0].occurrences[0].context;
    assert.equal(context.before, "See ");
    assert.equal(context.text, `[T](inkleaf:note/${target._id})`);
    assert.match(context.after, /^ and \[\[Ghost \d\]\] here$/);

    for (const query of [
      "?limit=0",
      "?limit=101",
      "?limit=1.5",
      "?limit=abc",
      "?offset=-1",
      "?limit=1&limit=2",
      "?state=bogus",
    ])
      assert.equal((await get(`/links/unresolved${query}`)).status, 400, query);
    const first = await (
      await get("/links/unresolved?state=unbound&limit=2")
    ).json();
    assert.equal(first.total, 3);
    assert.equal(first.items.length, 2);
    assert.equal(first.nextOffset, 2);
    const last = await (
      await get("/links/unresolved?state=unbound&limit=2&offset=2")
    ).json();
    assert.equal(last.items.length, 1);
    assert.equal(last.nextOffset, null);
    const group = last.items[0];
    const source = (await notes.getNoteById(group.source.id))!;
    assert.equal(group.source.updatedAt, source.updatedAt);
    assert.equal(group.source.indexedVersion, source.updatedAt);
    const [occurrence] = group.occurrences;
    assert.equal(
      source.markdown.slice(occurrence.start, occurrence.end),
      `[[${occurrence.label}]]`,
    );
    assert.equal(
      (await (await get("/links/unresolved?state=missing")).json()).total,
      0,
    );

    const status = await (await get("/links/status")).json();
    assert.deepEqual(
      { total: status.total, pending: status.pending, failed: status.failed },
      { total: 4, pending: 0, failed: 0 },
    );
    const rebuild = await fetch(`http://127.0.0.1:${port}/api/links/rebuild`, {
      method: "POST",
    });
    assert.equal(rebuild.status, 202);
    assert.equal((await rebuild.json()).queued, 4);
  } finally {
    server.close();
  }
});

test("the background indexer starts, catches up and stops with the backend", async () => {
  open();
  const note = await notes.createNote({
    title: "Bg",
    markdown: `[[Somewhere]]`,
    tags: [],
    notebookId: "default",
  });
  links.startLinkIndexer();
  try {
    for (let i = 0; i < 500 && state(note._id).pending; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(state(note._id).pending, 0);
    await notes.updateNote(note._id, { markdown: "[[Elsewhere]]" });
    for (let i = 0; i < 500 && state(note._id).pending; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      edges().map((e) => e[3]),
      ["Elsewhere"],
    );
    assert.equal(links.getLinkIndexStatus().running, true);
  } finally {
    await links.stopLinkIndexer();
  }
  assert.equal(links.getLinkIndexStatus().running, false);
});

test("save and sync results match with indexing working, delayed or failing", async () => {
  // One scripted session of saves, a conflict, trash, restore, revision
  // restore, push and pull to a second device. Only the indexer differs.
  async function session(mode: "working" | "delayed" | "failing") {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    links.setLinkParser(
      mode === "working"
        ? inline
        : mode === "delayed"
          ? async (markdown) => {
              await gate;
              return inline(markdown);
            }
          : async () => {
              throw new links.LinkIndexError("parse-error");
            },
    );
    const remote = collection() as FakeRemote;
    open();
    const background = links.drainLinkIndex();
    const statuses: unknown[] = [];
    const a = await notes.createNote({
      title: "A",
      markdown: "alpha",
      tags: ["x"],
      notebookId: "default",
    });
    const b = await notes.createNote({
      title: "B",
      markdown: `[A](inkleaf:note/${a._id}) [[Ghost]]`,
      tags: [],
      notebookId: "default",
    });
    const drains = [background, links.drainLinkIndex()];
    const edited = await notes.updateNote(
      b._id,
      { markdown: `[[Ghost]] [A](inkleaf:note/${a._id})` },
      b.updatedAt,
    );
    statuses.push(edited === "conflict" ? 409 : 200);
    statuses.push(
      (await notes.updateNote(b._id, { title: "stale" }, b.updatedAt)) ===
        "conflict"
        ? 409
        : 200,
    );
    statuses.push(
      await notes.deleteNote(a._id),
      (await notes.restoreNote(a._id)) !== null,
    );
    const [revision] = listRevisions(b._id);
    const copy =
      revision && (await notes.restoreRevision(b._id, revision.id, "copy"));
    statuses.push(Boolean(copy && copy !== "conflict"));
    drains.push(links.drainLinkIndex());
    await pushDirtyNotes(remote);
    const local = noteRows().map((r: any) => ({
      title: r.title,
      markdown: r.markdown.replaceAll(a._id, "A"),
      tags: r.tags,
      deleted: r.deleted,
      dirty: r.dirty,
      embedding_pending: r.embedding_pending,
      purge_pending: r.purge_pending,
      pushed: r.synced_version === r.updated_at,
      revisions: listRevisions(r.id).length,
    }));
    const remoteDocs = [...remote.docs.values()].map((d) => ({
      title: d.title,
      markdown: d.markdown?.replaceAll(a._id, "A"),
      deleted: d.deletedAt != null,
    }));
    // Let this device's drains finish before the store changes, so none of
    // them can resume against the second device's database.
    release();
    await Promise.all(drains);
    open();
    await pullRemoteChanges(remote);
    await links.drainLinkIndex();
    const pulled = noteRows().map((r: any) => [
      r.title,
      r.markdown.replaceAll(a._id, "A"),
    ]);
    const sort = (rows: any[]) => rows.map((r) => JSON.stringify(r)).sort();
    return {
      statuses,
      local: sort(local),
      remoteDocs: sort(remoteDocs),
      pulled: sort(pulled),
    };
  }
  const working = await session("working");
  assert.deepEqual(working.statuses, [200, 409, true, true, true]);
  assert.deepEqual(await session("delayed"), working);
  assert.deepEqual(await session("failing"), working);
});

test("parse timeouts exclude worker startup, which has its own limit", async () => {
  // Cold workers spawn and load micromark concurrently. Each parse budget
  // starts only once its worker reports that the parser is ready.
  const workers = Array.from({ length: 8 }, () => new links.ParseWorker(150));
  try {
    const results = await Promise.all(
      workers.map((w) => w.parse(`[x](inkleaf:note/${ORCHARD_APPLES}) [[y]]`)),
    );
    for (const rows of results) assert.equal(rows.length, 2);
  } finally {
    for (const w of workers) w.terminate();
  }
  const stuck = new links.ParseWorker(60_000, 1);
  try {
    const error = await stuck.parse("[[x]]").catch((e: unknown) => e);
    assert.ok(error instanceof links.LinkIndexError);
    assert.equal(error.code, "worker-exit");
  } finally {
    stuck.terminate();
  }
});

test("stored excerpts stay bounded and line-limited", () => {
  const long = "word ".repeat(200_000) + "[[T]]" + " tail".repeat(50);
  const started = performance.now();
  for (let i = 0; i < 1000; i++)
    links.occurrenceContext(long, 1_000_000, 1_000_005);
  assert.ok(performance.now() - started < 500, "no scan to the line start");
  const context = links.occurrenceContext(long, 1_000_000, 1_000_005)!;
  assert.ok(context.before.startsWith("…") && context.after.endsWith("…"));
  assert.equal(context.text, "[[T]]");
  assert.deepEqual(links.occurrenceContext("one\n🍎 [[T]] two\nthree", 7, 12), {
    before: "🍎 ",
    text: "[[T]]",
    after: " two",
  });
  assert.equal(links.occurrenceContext("short", 3, 10), null);
});

test("backlinks page by source with occurrence totals", async () => {
  open();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const get = (path: string) => fetch(`http://127.0.0.1:${port}/api${path}`);
  try {
    const target = await notes.createNote({
      title: "Hub",
      markdown: "",
      tags: [],
      notebookId: "default",
    });
    const link = `[Hub](inkleaf:note/${target._id})`;
    for (let i = 0; i < 3; i++)
      await notes.createNote({
        title: `Source ${i}`,
        markdown: `${link} ${link}\n${link}`,
        tags: [],
        notebookId: "default",
      });
    await links.drainLinkIndex();
    for (const query of [
      "?backlinkLimit=0",
      "?backlinkLimit=501",
      "?backlinkOffset=x",
    ])
      assert.equal(
        (await get(`/notes/${target._id}/links${query}`)).status,
        400,
      );
    const first = await (
      await get(`/notes/${target._id}/links?backlinkLimit=2`)
    ).json();
    assert.equal(first.backlinkCount, 3);
    assert.equal(first.backlinkOccurrenceCount, 9);
    assert.equal(first.backlinks.length, 2);
    assert.equal(first.backlinkNextOffset, 2);
    assert.deepEqual(
      first.backlinks.map((g: { count: number }) => g.count),
      [3, 3],
    );
    assert.deepEqual(first.backlinks[0].occurrences[2].context, {
      before: "",
      text: link,
      after: "",
    });
    const rest = await (
      await get(`/notes/${target._id}/links?backlinkLimit=2&backlinkOffset=2`)
    ).json();
    assert.equal(rest.backlinks.length, 1);
    assert.equal(rest.backlinkNextOffset, null);
  } finally {
    server.close();
  }
});

test("a store indexed without excerpts gains them on upgrade", async () => {
  open("pre-excerpts");
  await notes.createNote({
    title: "S",
    markdown: "See [[Elsewhere]]",
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  // Recreate the table as an earlier development build left it.
  getSqlite().exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE note_links_old AS SELECT source_id, ordinal, target_id, label, start_offset, end_offset FROM note_links;
    DROP TABLE note_links;
    ALTER TABLE note_links_old RENAME TO note_links;
    PRAGMA foreign_keys = ON;
  `);
  open("pre-excerpts");
  assert.equal(pendingCount(), 1);
  await links.drainLinkIndex();
  assert.deepEqual(
    linkRows().map((row) => [row.label, row.context_before, row.context_text]),
    [["Elsewhere", "See ", "[[Elsewhere]]"]],
  );
});

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("excerpt truncation never splits a surrogate pair", () => {
  // The 400-unit source cap lands between the halves of an emoji.
  const atSourceCap = "[[" + "a".repeat(397) + "🍎" + "]]";
  // The 159-unit text cap lands between the halves of an emoji.
  const atTextCap = "[[" + "a".repeat(156) + "🍎".repeat(20) + "]]";
  for (const markdown of [atSourceCap, atTextCap]) {
    const context = links.occurrenceContext(markdown, 0, markdown.length)!;
    assert.ok(!LONE_SURROGATE.test(context.text), context.text.slice(-4));
    assert.ok(context.text.endsWith("…"));
  }
  const emoji = "🍎".repeat(100);
  const label = "[[" + emoji + "]]";
  const context = links.occurrenceContext(label, 0, label.length)!;
  assert.ok(!LONE_SURROGATE.test(context.text));
});

test("a parser that fails to load is retried in a worker, not inline", async () => {
  const broken = new links.ParseWorker(
    1000,
    15_000,
    pathToFileURL(join(dir, "missing-parser.js")).href,
  );
  try {
    for (let i = 0; i < 2; i++) {
      const error = await broken.parse("[[x]]").catch((e: unknown) => e);
      assert.ok(error instanceof links.LinkIndexError);
      assert.equal(error.code, "worker-exit");
    }
  } finally {
    broken.terminate();
  }
});

test("a write lock held elsewhere pauses indexing without recording failures", async () => {
  open("locked");
  const note = await notes.createNote({
    title: "L",
    markdown: "[[Locked]]",
    tags: [],
    notebookId: "default",
  });
  links.setLinkParser(inline);
  const other = new DatabaseSync(config.sqlitePath);
  other.exec("BEGIN IMMEDIATE");
  try {
    await links.drainLinkIndex();
    assert.equal(state(note._id).pending, 1);
    assert.equal(state(note._id).attempts, 0, "a lock is not a parse failure");
    const paused = links.getLinkIndexStatus().pausedUntil;
    assert.ok(paused && Date.parse(paused) > Date.now());
    // While paused, a pass touches nothing and returns at once.
    const started = performance.now();
    assert.equal(await links.drainLinkIndex(), 0);
    assert.ok(performance.now() - started < 500);
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
  links.resetLinkIndexBackoff();
  await links.drainLinkIndex();
  assert.equal(state(note._id).pending, 0);
  assert.equal(links.getLinkIndexStatus().pausedUntil, null);
});
