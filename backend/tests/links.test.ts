import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { ObjectId } from "mongodb";
import {
  NOTE_LINK_PARSER_VERSION,
  exceedsParseMemory,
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
import { SCHEMA_1_6_3 } from "./helpers/schema-1.6.3.js";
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
const linkCreate = await import("../src/services/link-create.service.js");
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
// Notes as 1.8.0 stored them. search_markdown and search_source are derived
// search text.
const noteRows = () =>
  getSqlite()
    .prepare("SELECT * FROM notes ORDER BY id")
    .all()
    .map((row) => {
      const copy = Object.assign(Object.create(null), row) as Record<string, unknown>;
      delete copy.search_markdown;
      delete copy.search_source;
      return copy;
    });
const pendingCount = () =>
  (
    getSqlite()
      .prepare("SELECT COUNT(*) AS c FROM link_index_state WHERE pending = 1")
      .get() as { c: number }
  ).c;
const inline = async (markdown: string) => links.parseInline(markdown);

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
  // Index maintenance never bumps timestamps, flags or revisions.
  assert.deepEqual(noteRows(), legacyNotes);
  // FTS now reads link labels: the rebuilt index matches its content and
  // destinations are not searchable.
  getSqlite().exec("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)");
  const ftsHits = (query: string) =>
    getSqlite()
      .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
      .all(`"${query}"`).length;
  // These IDs appear only as link destinations (the fixture's code block
  // keeps its own literal sample, which stays searchable).
  assert.equal(ftsHits(MISSING), 0);
  assert.equal(ftsHits(LATE), 0);
  assert.ok(ftsHits("Planting") > 0);
  assert.match(
    (getSqlite().prepare("SELECT sql FROM sqlite_master WHERE name = 'notes_fts'").get() as { sql: string }).sql,
    /notes_fts_source/,
  );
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
    assert.equal((await parsing).occurrences.length, 9000);

    const error = await quick.parse(stuckBody).catch((e: unknown) => e);
    assert.ok(error instanceof links.LinkIndexError);
    assert.equal(error.code, "timeout");
    // A fresh process replaces the stuck one.
    assert.deepEqual(
      (
        await quick.parse(`[x](inkleaf:note/${ORCHARD_APPLES})`)
      ).occurrences.map((o) => o.targetId),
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
    // Excerpts show labels: the occurrence's own and its neighbors'.
    assert.equal(context.before, "See ");
    assert.equal(context.text, "T");
    assert.match(context.after, /^ and Ghost \d here$/);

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

    const broken = await notes.createNote({
      title: "Broken",
      markdown: "A [bad](inkleaf:note/xyz) link",
      tags: [],
      notebookId: "default",
    });
    await links.drainLinkIndex();
    const malformed = await (
      await get("/links/unresolved?state=malformed")
    ).json();
    assert.equal(malformed.total, 1);
    assert.deepEqual(malformed.items[0].occurrences[0], {
      ordinal: 0,
      kind: "malformed",
      label: "bad",
      start: 2,
      end: 25,
      targetId: null,
      reason: "malformed",
      malformedReason: "invalid-target",
      context: {
        before: "A ",
        text: "[bad](inkleaf:note/xyz)",
        after: " link",
      },
    });
    const all = await (await get("/links/unresolved")).json();
    assert.equal(all.total, 4);
    assert.ok(
      all.items.some(
        (g: { source: { id: string } }) => g.source.id === broken._id,
      ),
    );

    const status = await (await get("/links/status")).json();
    assert.deepEqual(
      {
        total: status.total,
        pending: status.pending,
        failed: status.failed,
        tooLarge: status.tooLarge,
      },
      { total: 5, pending: 0, failed: 0, tooLarge: 0 },
    );
    const rebuild = await fetch(`http://127.0.0.1:${port}/api/links/rebuild`, {
      method: "POST",
    });
    assert.equal(rebuild.status, 202);
    assert.equal((await rebuild.json()).queued, 5);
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
  // Loading takes longer than the parse budget, which starts only once the
  // parser reports that it is ready.
  const parser = join(dir, "slow-parser.mjs");
  writeFileSync(
    parser,
    `await new Promise((r) => setTimeout(r, 1500));\nexport * from ${JSON.stringify(import.meta.resolve("@inkleaf/note-links"))};`,
  );
  const workers = Array.from({ length: 4 }, () => new links.ParseWorker(1000, 15_000, pathToFileURL(parser).href));
  try {
    const results = await Promise.all(
      workers.map((w) => w.parse(`[x](inkleaf:note/${ORCHARD_APPLES}) [[y]]`)),
    );
    for (const parsed of results) assert.equal(parsed.occurrences.length, 2);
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
      text: "Hub",
      after: "",
    });
    assert.deepEqual(first.backlinks[0].occurrences[0].context, {
      before: "",
      text: "Hub",
      after: " Hub",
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
    [["Elsewhere", "See ", "Elsewhere"]],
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

test("a parser that fails to load is retried, not run inline", async () => {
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

const RAW_LINK = /inkleaf:|\]\(|\[\[|\]\]/i;
const excerptRows = (table: "note_links" | "note_link_malformed") =>
  getSqlite()
    .prepare(
      `SELECT start_offset, context_before, context_text, context_after FROM ${table} ORDER BY source_id, start_offset`,
    )
    .all() as unknown as {
    start_offset: number;
    context_before: string;
    context_text: string;
    context_after: string;
  }[];

test("excerpts show neighboring links as labels, dropping links cut at the edge", async () => {
  open();
  const a = ORCHARD_APPLES;
  const lines = [
    // Several links in one excerpt, all within reach.
    `See [Alpha](inkleaf:note/${a}) and [[Beta]] near [Gamma](inkleaf:note/${a}) end`,
    // A long line: the neighbors at both edges fall outside the lookaround.
    `[Far left](inkleaf:note/${a}) ${"filler ".repeat(70)}[[Middle]]${" filler".repeat(70)} [Far right](inkleaf:note/${a})`,
    // Links straddling the rendered stretch on each side. Short labels
    // between them render small, so the cut is visible in the excerpt.
    `[Edge label](inkleaf:note/${a}) ${`[a](inkleaf:note/${a}) `.repeat(9)}[[Center]]${` [a](inkleaf:note/${a})`.repeat(9)} [Edge right](inkleaf:note/${a})`,
  ];
  await notes.createNote({
    title: "Excerpts",
    markdown: lines.join("\n"),
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  const rows = excerptRows("note_links");
  for (const row of rows) {
    for (const part of [
      row.context_before,
      row.context_text,
      row.context_after,
    ])
      assert.doesNotMatch(part, RAW_LINK, part);
  }
  const at = (label: string) => rows.find((r) => r.context_text === label)!;
  assert.deepEqual(
    [at("Beta").context_before, at("Beta").context_after],
    ["See Alpha and ", " near Gamma end"],
  );
  assert.deepEqual(
    [at("Alpha").context_before, at("Alpha").context_after],
    ["See ", " and Beta near Gamma end"],
  );
  const middle = at("Middle");
  assert.ok(middle.context_before.startsWith("…filler"));
  assert.ok(middle.context_after.endsWith("filler…"));
  const center = at("Center");
  assert.equal(center.context_before, "…a a a a a a a a a ");
  assert.equal(center.context_after, " a a a a a a a a a…");
});

test("malformed labels never leak destinations, titles or IDs", async () => {
  open();
  const id = "507f1f77bcf86cd799439011";
  // [link, label, trailing blocks]
  const cases: [string, string, string?][] = [
    ['[bad](inkleaf:note/123 "q](r")', "bad"],
    [`[enc](&#105;nkleaf:note/${id} "a](b")`, "enc"],
    ["[bad](<inkleaf:note/12](3>)", "bad"],
    ["[a \\] b](inkleaf:note/12)", "a ] b"],
    ["[x \\] y][r]", "x ] y", `\n\n[r]: inkleaf:note/${id} "t](u"`],
  ];
  const sources: string[] = [];
  for (const [markdown, , blocks = ""] of cases)
    sources.push(
      (
        await notes.createNote({
          title: "Leak",
          markdown: `See [[Good]] then ${markdown} end${blocks}`,
          tags: [],
          notebookId: "default",
        })
      )._id,
    );
  await links.drainLinkIndex();
  const LEAK = /nkleaf|[0-9a-f]{24}/i;
  const malformed = links.listUnresolved("malformed", 50, 0).items;
  cases.forEach(([, label], i) => {
    const group = malformed.find((g) => g.source.id === sources[i])!;
    const [first] = group.occurrences;
    assert.equal(first.label, label);
    for (const o of group.occurrences) {
      assert.doesNotMatch(o.label, LEAK);
      // The raw range is the excerpt text, for repair; its neighbors are
      // rendered labels.
      assert.doesNotMatch(o.context!.before + o.context!.after, LEAK);
    }
    const good = links.getNoteLinks(sources[i])!.outgoing[0];
    assert.equal(good.context!.after, ` then ${label} end`);
  });
  for (const row of excerptRows("note_links"))
    for (const part of [
      row.context_before,
      row.context_text,
      row.context_after,
    ])
      assert.doesNotMatch(part, LEAK, part);
});

test("malformed internal links are listed for attention, never as links", async () => {
  open();
  const id = ORCHARD_APPLES;
  const markdown = [
    `Good [ok](inkleaf:note/${id}) and [[Title]].`,
    `Short ID [bad](inkleaf:note/12345) here.`,
    `Autolink <inkleaf:note/${id}> here.`,
    `Reference [via ref][r] here.`,
    "",
    `[r]: inkleaf:note/${id}`,
  ].join("\n");
  const source = await notes.createNote({
    title: "Malformed",
    markdown,
    tags: [],
    notebookId: "default",
  });
  // Only a malformed destination, in another letter case, with no `[[`.
  const upper = await notes.createNote({
    title: "Upper",
    markdown: "Odd [x](INKLEAF:note/abc) link",
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();

  const outgoing = links.getNoteLinks(source._id)!.outgoing;
  assert.deepEqual(
    outgoing.map((o) => [o.kind, o.label]),
    [
      ["bound", "ok"],
      ["unbound", "Title"],
    ],
  );
  assert.equal(links.getNoteLinks(id), null, "the target is not a local note");

  const page = links.listUnresolved("malformed", 50, 0);
  assert.equal(page.total, 2);
  const group = page.items.find((g) => g.source.id === source._id)!;
  assert.deepEqual(
    group.occurrences.map((o) => [
      o.kind,
      o.reason,
      o.malformedReason,
      o.label,
    ]),
    [
      ["malformed", "malformed", "invalid-target", "bad"],
      ["malformed", "malformed", "autolink", ""],
      ["malformed", "malformed", "reference", "via ref"],
      ["malformed", "malformed", "definition", ""],
    ],
  );
  for (const o of group.occurrences) {
    // Positions locate the raw source, which is what needs repair.
    assert.equal(o.context!.text, markdown.slice(o.start, o.end));
    assert.doesNotMatch(o.context!.before + o.context!.after, RAW_LINK);
  }
  assert.equal(group.occurrences[0].context!.before, "Short ID ");
  const upperGroup = page.items.find((g) => g.source.id === upper._id)!;
  assert.deepEqual(
    upperGroup.occurrences.map((o) => [o.malformedReason, o.label]),
    [["invalid-target", "x"]],
  );

  // `all` includes malformed ranges in document order with the rest.
  const all = links
    .listUnresolved("all", 50, 0)
    .items.find((g) => g.source.id === source._id)!;
  assert.deepEqual(
    all.occurrences.map((o) => o.reason),
    ["missing", "unbound", "malformed", "malformed", "malformed", "malformed"],
  );
  // Fixing the text removes the entries; trashing the source hides them.
  await notes.updateNote(upper._id, { markdown: "Odd x link" });
  await links.drainLinkIndex();
  assert.equal(links.listUnresolved("malformed", 50, 0).total, 1);
  await notes.deleteNote(source._id);
  assert.equal(links.listUnresolved("malformed", 50, 0).total, 0);
});

test("a body too large to parse keeps its previous links until it changes", async () => {
  open();
  const target = await notes.createNote({
    title: "Target",
    markdown: "",
    tags: [],
    notebookId: "default",
  });
  const link = `[T](inkleaf:note/${target._id})`;
  const note = await notes.createNote({
    title: "Big",
    markdown: `Before ${link}`,
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  let calls = 0;
  links.setLinkParser(async () => {
    calls++;
    throw new links.LinkIndexError("timeout");
  });
  await notes.updateNote(note._id, { markdown: `After ${link} [[New]]` });
  await links.drainLinkIndex();
  assert.equal(calls, 1);
  const status = links.getNoteLinks(note._id)!.index;
  assert.equal(status.state, "too_large");
  assert.equal(status.error, "too-large");
  assert.deepEqual(
    links.getNoteLinks(target._id)!.backlinks.map((g) => g.stale),
    [true],
    "previous rows stay, marked stale",
  );
  const counts = links.getLinkIndexStatus();
  assert.deepEqual([counts.pending, counts.failed, counts.tooLarge], [0, 0, 1]);
  // Later passes, restarts and timestamp-only writes do not retry it.
  await links.drainLinkIndex();
  links.recoverLinkIndex();
  await notes.deleteNote(note._id);
  await notes.restoreNote(note._id);
  await links.drainLinkIndex();
  assert.equal(calls, 1);

  // A parser or format upgrade retries it once under the new versions.
  for (const versions of [
    `0:${links.LINK_INDEX_FORMAT_VERSION}`,
    "1:1",
    null,
  ]) {
    getSqlite()
      .prepare(
        "UPDATE link_index_state SET too_large_versions = ? WHERE source_id = ?",
      )
      .run(versions, note._id);
    const before: number = calls;
    assert.equal(links.recoverLinkIndex().enqueued, 1);
    assert.equal(links.getNoteLinks(note._id)!.index.state, "pending");
    assert.equal(links.getLinkIndexStatus().tooLarge, 0);
    await links.drainLinkIndex();
    assert.equal(calls, before + 1);
    assert.equal(links.getNoteLinks(note._id)!.index.state, "too_large");
    assert.equal(links.recoverLinkIndex().enqueued, 0);
  }

  // A markdown change makes it eligible again.
  links.setLinkParser(null);
  await notes.updateNote(note._id, { markdown: `Edited ${link} [[New]]` });
  await links.drainLinkIndex();
  assert.equal(links.getNoteLinks(note._id)!.index.state, "current");
  assert.equal(links.getLinkIndexStatus().tooLarge, 0);

  // A paragraph over the measured bound is skipped without parsing.
  links.setLinkParser(async () => {
    calls++;
    return links.parseInline("");
  });
  const giant = "a".repeat(links.MAX_PARAGRAPH_UNITS) + ` ${link}`;
  const parsedBefore: number = calls;
  await notes.updateNote(note._id, { markdown: giant });
  await links.drainLinkIndex();
  assert.equal(calls, parsedBefore);
  assert.equal(links.getNoteLinks(note._id)!.index.state, "too_large");
  // An explicit rebuild retries it.
  links.rebuildLinkIndex();
  assert.equal(links.getNoteLinks(note._id)!.index.state, "pending");

  const half = "b".repeat(links.MAX_PARAGRAPH_UNITS / 2 + 1);
  assert.equal(links.exceedsParseBound(`${half}\n\n${half}`), false);
  assert.equal(links.exceedsParseBound(`${half}\n${half}`), true);
});

// 256 MB, far below the real limit but well above the sizes where a worker
// that runs out of memory was seen to abort the whole process.
const TEST_HEAP_MB = 256;
// Many blocks: the estimate refuses it. Few blocks full of formatting: the
// estimate passes it and the worker runs out of memory.
const DENSE = "a\n\n".repeat(200_000);
const DENSE_INLINE = ("*a* `b` **c** ".repeat(60) + "\n\n").repeat(8_000);

for (const [what, dense, parses] of [
  ["estimated to need too much memory", DENSE, false],
  ["that runs the worker out of memory", DENSE_INLINE, true],
] as const)
  test(`a body ${what} is too large at once, and the queue goes on`, async () => {
    assert.equal(exceedsParseMemory(dense, TEST_HEAP_MB), !parses);
    const store = `dense-${parses}`;
    open(store);
    const create = (title: string, markdown: string) =>
      notes.createNote({ title, markdown, tags: [], notebookId: "default" });
    const target = await create("Target", "");
    const link = `[T](inkleaf:note/${target._id})`;
    const note = await create("Dense", link);
    const worker = new links.ParseWorker(60_000, 15_000, undefined, TEST_HEAP_MB);
    const asked: string[] = [];
    links.setLinkParser((markdown) => {
      asked.push(markdown.length > 1000 ? "dense" : markdown);
      return worker.parse(markdown);
    });
    const state = (id: string) => links.getNoteLinks(id)!.index.state;
    try {
      await links.drainLinkIndex();
      await notes.updateNote(note._id, { markdown: `${link}\n\n${dense}` });
      // An ordinary note, older than the dense one, so queued behind it.
      const behind = await create("Behind", `Behind ${link}`);
      getSqlite().prepare("UPDATE notes SET updated_at = 1 WHERE id = ?").run(behind._id);
      asked.length = 0;
      await links.drainLinkIndex();
      assert.deepEqual(asked, ["dense", `Behind ${link}`]);
      assert.equal(state(note._id), "too_large");
      assert.equal(state(behind._id), "current");
      const counts = links.getLinkIndexStatus();
      assert.deepEqual([counts.pending, counts.failed, counts.tooLarge], [0, 0, 1]);
      // Its previous link stays, marked stale.
      const backlinks = links.getNoteLinks(target._id)!.backlinks;
      assert.deepEqual(backlinks.map((g) => [g.sourceId, g.stale]).sort(), [[note._id, true], [behind._id, false]].sort());
      // "Create and link" gives the same answer instead of a server error.
      const saved = (await notes.getNoteById(note._id))!;
      const response = await linkCreate.createLinkedNote(note._id, {
        operationId: `op-${store}-0000`,
        expectedUpdatedAt: saved.updatedAt,
        start: 0,
        end: link.length,
        expected: link,
        title: "New",
      });
      assert.equal(response.status, "too-large");

      // A restart doesn't parse it again. An edit does.
      open(store);
      links.recoverLinkIndex();
      asked.length = 0;
      await links.drainLinkIndex();
      assert.deepEqual(asked, []);
      assert.equal(state(note._id), "too_large");
      await notes.updateNote(note._id, { markdown: `Short ${link}` });
      await links.drainLinkIndex();
      assert.equal(state(note._id), "current");
    } finally {
      worker.terminate();
    }
  });

test("only the body being parsed is blamed for a failure", async () => {
  const code = (e: unknown) => (e as { code: string }).code;
  const ordinary = `[x](inkleaf:note/${ORCHARD_APPLES})`;
  const worker = new links.ParseWorker(60_000, 15_000, undefined, TEST_HEAP_MB);
  const quick = new links.ParseWorker(300);
  const stopped = new links.ParseWorker();
  try {
    const [dense, behind] = await Promise.allSettled([worker.parse(DENSE_INLINE), worker.parse(ordinary)]);
    assert.equal(dense.status === "rejected" && code(dense.reason), "out-of-memory");
    assert.ok(behind.status === "fulfilled" && behind.value.occurrences.length === 1);
    // Likewise for a timeout: waiting doesn't use up the next body's time.
    const slow = "*a".repeat(400_000);
    const [late, next] = await Promise.allSettled([quick.parse(slow), quick.parse(ordinary)]);
    assert.equal(late.status === "rejected" && code(late.reason), "timeout");
    assert.equal(next.status, "fulfilled");
    // Stopping ends the parse in progress and those waiting.
    const parses = [stopped.parse(slow), stopped.parse(ordinary)].map((p) => p.then(() => "done", code));
    await new Promise((resolve) => setTimeout(resolve, 300));
    stopped.terminate();
    assert.deepEqual(await Promise.all(parses), ["stopped", "stopped"]);
  } finally {
    for (const w of [worker, quick, stopped]) w.terminate();
  }
  // Too little memory to load the parser says nothing about the body.
  const parser = join(dir, "hungry-parser.mjs");
  writeFileSync(parser, "const a = []; for (let i = 0; i < 200_000; i++) a.push(new Array(1000).fill(i));");
  const hungry = new links.ParseWorker(60_000, 15_000, pathToFileURL(parser).href, TEST_HEAP_MB);
  assert.equal(await hungry.parse(ordinary).then(() => "done", code), "worker-exit");
  hungry.terminate();
});

const OPEN_STORE =
  'const { getSqlite, closeSqlite } = await import("./src/db/sqlite.ts"); getSqlite(); closeSqlite();';
const openElsewhere = (path: string, before = "") =>
  [
    ["--import", "tsx", "--input-type=module", "-e", before + OPEN_STORE],
    { cwd: join(import.meta.dirname, ".."), env: { ...process.env, SQLITE_PATH: path } },
  ] as const;

test("a store another process has locked for a moment still opens", async () => {
  // Not yet in WAL mode, so the first statement needs the lock too.
  const path = join(dir, "briefly-locked.db");
  const other = new DatabaseSync(path);
  other.exec("CREATE TABLE t (x); BEGIN EXCLUSIVE;");
  const [args, options] = openElsewhere(path, 'process.stdout.write("opening\\n");');
  const child = spawn(process.execPath, args, options);
  let errors = "";
  child.stderr.on("data", (d) => (errors += d));
  const exited = once(child, "exit");
  await once(child.stdout, "data");
  // It opens the store within this time, and waits up to a second.
  await new Promise((resolve) => setTimeout(resolve, 700));
  other.exec("COMMIT");
  other.close();
  assert.equal((await exited)[0], 0, errors);
});

test("many processes can open one new store at once", async () => {
  for (let round = 0; round < 3; round++) {
    const [args, options] = openElsewhere(join(dir, `crowd-${round}.db`));
    const results = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const child = spawn(process.execPath, args, options);
        let errors = "";
        child.stdout.resume();
        child.stderr.on("data", (d) => (errors += d));
        return (await once(child, "exit"))[0] === 0 ? "ok" : errors;
      }),
    );
    assert.deepEqual(results, results.map(() => "ok"));
  }
});

for (const [version, schema] of [
  ["1.6.3", SCHEMA_1_6_3],
  ["1.8.0", SCHEMA_1_8_0],
] as const) {
  const oldStore = (path: string) => {
    const old = new DatabaseSync(path);
    old.exec(schema);
    old
      .prepare("INSERT INTO notes (id, title, markdown, created_at, updated_at) VALUES (?, 'Kept', 'body', 1, 2)")
      .run(ORCHARD_APPLES);
    old.close();
  };
  const contents = (path: string) => {
    const db = new DatabaseSync(path);
    try {
      return {
        columns: (db.prepare("PRAGMA table_info(notes)").all() as { name: string }[]).map((c) => c.name).sort(),
        notes: db.prepare("SELECT title, markdown, created_at, updated_at FROM notes").all(),
        found: db.prepare("SELECT COUNT(*) AS n FROM notes_fts WHERE notes_fts MATCH 'body'").get(),
        queued: db.prepare("SELECT source_id, pending FROM link_index_state").all(),
      };
    } finally {
      db.close();
    }
  };

  test(`another process can upgrade a ${version} store between the check and any change`, () => {
    const alone = join(dir, `alone-${version}.db`);
    oldStore(alone);
    Object.assign(config, { sqlitePath: alone });
    closeSqlite();
    getSqlite();
    closeSqlite();
    const expected = contents(alone);

    const path = join(dir, `raced-${version}.db`);
    oldStore(path);
    Object.assign(config, { sqlitePath: path });
    const exec = DatabaseSync.prototype.exec;
    let raced = false;
    DatabaseSync.prototype.exec = function (sql: string) {
      if (!raced && (sql === "BEGIN IMMEDIATE" || sql.startsWith("ALTER TABLE"))) {
        raced = true;
        const [args, options] = openElsewhere(path);
        const other = spawnSync(process.execPath, args, { ...options, encoding: "utf8" });
        assert.equal(other.status, 0, other.stderr);
      }
      return exec.call(this, sql);
    };
    try {
      getSqlite();
    } finally {
      DatabaseSync.prototype.exec = exec;
      closeSqlite();
    }
    assert.equal(raced, true);
    assert.deepEqual(contents(path), expected);
  });

  test(`many processes can upgrade one ${version} store at once`, async () => {
    const path = join(dir, `crowd-${version}.db`);
    oldStore(path);
    const [args, options] = openElsewhere(path);
    const results = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const child = spawn(process.execPath, args, options);
        let errors = "";
        child.stdout.resume();
        child.stderr.on("data", (d) => (errors += d));
        return (await once(child, "exit"))[0] === 0 ? "ok" : errors;
      }),
    );
    assert.deepEqual(results, results.map(() => "ok"));
    assert.equal(contents(path).notes.length, 1);
  });
}

test("a search index another process just rebuilt isn't rebuilt and requeued", async () => {
  open("rebuilt");
  await notes.createNote({ title: "S", markdown: "[[Linked]]", tags: [], notebookId: "default" });
  getSqlite().exec("DROP TRIGGER notes_fts_update");
  closeSqlite();
  const exec = DatabaseSync.prototype.exec;
  let raced: unknown;
  const generation = () => {
    const db = new DatabaseSync(config.sqlitePath);
    try {
      return db.prepare("SELECT generation FROM link_index_state").get();
    } finally {
      db.close();
    }
  };
  DatabaseSync.prototype.exec = function (sql: string) {
    if (!raced && sql === "BEGIN IMMEDIATE") {
      const [args, options] = openElsewhere(config.sqlitePath);
      const other = spawnSync(process.execPath, args, { ...options, encoding: "utf8" });
      assert.equal(other.status, 0, other.stderr);
      raced = generation();
    }
    return exec.call(this, sql);
  };
  try {
    getSqlite();
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert.ok(raced);
  assert.deepEqual(generation(), raced);
});

test("an index from format 1 rebuilds with label excerpts and malformed rows", async () => {
  open("format-1");
  const markdown = `See [A](inkleaf:note/${ORCHARD_APPLES}) and [bad](inkleaf:note/1)`;
  await notes.createNote({
    title: "S",
    markdown,
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  // Leave the store as the first link index build did.
  getSqlite().exec(`
    DROP TABLE note_link_malformed;
    ALTER TABLE link_index_state DROP COLUMN too_large_generation;
    ALTER TABLE link_index_state DROP COLUMN too_large_versions;
    UPDATE link_index_state SET format_version = 1;
    UPDATE note_links SET context_text = '[A](inkleaf:note/${ORCHARD_APPLES})';
  `);
  open("format-1");
  links.recoverLinkIndex();
  assert.equal(pendingCount(), 1);
  await links.drainLinkIndex();
  assert.deepEqual(
    linkRows().map((row) => [row.context_text, row.context_after]),
    [["A", " and bad"]],
  );
  assert.deepEqual(
    links
      .listUnresolved("malformed", 50, 0)
      .items[0].occurrences.map((o) => [o.label, o.context!.before]),
    [["bad", "See A and "]],
  );
  assert.equal(links.getLinkIndexStatus().tooLarge, 0);
});

// FTS reads link labels through notes_fts_source. Checks the index
// against its content and returns the rowids matching one quoted term.
function ftsCheck(term: string) {
  const db = getSqlite();
  db.exec("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)");
  return (
    db.prepare("SELECT n.id FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid WHERE notes_fts MATCH ?")
      .all(`"${term}"`) as { id: string }[]
  ).map((r) => r.id);
}

for (const recursive of ["OFF", "ON"]) {
  test(`FTS stays consistent with recursive_triggers ${recursive}`, async () => {
    const db = open();
    db.exec(`PRAGMA recursive_triggers = ${recursive}`);
    links.setLinkParser(inline);
    const note = await notes.createNote({
      title: "Hedge",
      markdown: `Plant [Hawthorn](inkleaf:note/${ORCHARD_APPLES}) now.`,
      tags: [],
      notebookId: "default",
    });
    await links.drainLinkIndex();
    assert.deepEqual(ftsCheck(ORCHARD_APPLES), []);
    assert.deepEqual(ftsCheck("hawthorn"), [note._id]);
    // A markdown edit with a projection in place, then a title-only edit
    // while that projection is stale, then the indexer catching up.
    await notes.updateNote(note._id, {
      markdown: `Plant [Blackthorn](inkleaf:note/${ORCHARD_PEARS}) later.`,
    });
    assert.deepEqual(ftsCheck("blackthorn"), [note._id]);
    assert.deepEqual(ftsCheck("hawthorn"), []);
    await notes.updateNote(note._id, { title: "Hedgerow" });
    assert.deepEqual(ftsCheck("hedgerow"), [note._id]);
    await links.drainLinkIndex();
    assert.deepEqual(ftsCheck(ORCHARD_PEARS), []);
    assert.deepEqual(ftsCheck("blackthorn"), [note._id]);
    // The same edits written directly, as another build or tool would.
    db.prepare("UPDATE notes SET markdown = ?, updated_at = updated_at + 1 WHERE id = ?").run(
      "Plain sloe text.",
      note._id,
    );
    assert.deepEqual(ftsCheck("sloe"), [note._id]);
    // The indexer clears the stale projection once the links are gone.
    await links.drainLinkIndex();
    assert.deepEqual(
      { ...(db.prepare("SELECT search_markdown, search_source FROM notes WHERE id = ?").get(note._id) as object) },
      { search_markdown: null, search_source: null },
    );
    assert.deepEqual(ftsCheck("sloe"), [note._id]);
    db.prepare("DELETE FROM notes WHERE id = ?").run(note._id);
    assert.deepEqual(ftsCheck("sloe"), []);
    links.setLinkParser(null);
    db.exec("PRAGMA recursive_triggers = OFF");
  });
}

test("startup repairs a missing FTS trigger and rebuilds the index", async () => {
  const name = `repair-${++stores}`;
  open(name);
  links.setLinkParser(inline);
  const note = await notes.createNote({
    title: "Repair",
    markdown: `See [Damson](inkleaf:note/${ORCHARD_APPLES}).`,
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  closeSqlite();
  // A tool drops a trigger, then edits the note without it.
  const other = new DatabaseSync(config.sqlitePath);
  other.exec("DROP TRIGGER notes_fts_update");
  other
    .prepare("UPDATE notes SET markdown = ?, updated_at = updated_at + 1 WHERE id = ?")
    .run(`See [Greengage](inkleaf:note/${ORCHARD_PEARS}).`, note._id);
  // Then a 1.8.0 build starts and fills the gap with its own raw-markdown
  // trigger. Startup replaces it.
  other.exec(SCHEMA_1_8_0);
  other.close();

  open(name);
  const triggers = (
    getSqlite()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('notes_ai', 'notes_ad', 'notes_fts_update')")
      .all() as { name: string }[]
  ).map((t) => t.name).sort();
  assert.deepEqual(triggers, ["notes_ad", "notes_ai", "notes_fts_update"]);
  assert.match(
    (getSqlite().prepare("SELECT sql FROM sqlite_master WHERE name = 'notes_fts_update'").get() as { sql: string }).sql,
    /search_source/,
  );
  assert.deepEqual(ftsCheck("greengage"), [note._id]);
  assert.deepEqual(ftsCheck("damson"), []);
  await links.drainLinkIndex();
  assert.deepEqual(ftsCheck(ORCHARD_PEARS), []);
  assert.deepEqual(ftsCheck("greengage"), [note._id]);
  // A healthy store is left alone on the next start.
  const before = getSqlite().prepare("SELECT sql FROM sqlite_master ORDER BY name").all();
  open(name);
  assert.deepEqual(getSqlite().prepare("SELECT sql FROM sqlite_master ORDER BY name").all(), before);
  assert.equal(state(note._id).pending, 0);
  links.setLinkParser(null);
});

test("running out of memory never stops the server", async () => {
  // V8 sometimes aborted the whole process when the parser was a worker
  // thread. An abort is forced here, because it is otherwise occasional.
  const parser = join(dir, "aborting-parser.mjs");
  writeFileSync(
    parser,
    `export const exceedsParseMemory = () => false;
     export const scanNoteLinks = (markdown) => (markdown === "abort" ? process.kill(process.pid, "SIGABRT") : { occurrences: [], malformed: [] });
     export default 0;`,
  );
  const worker = new links.ParseWorker(60_000, 15_000, pathToFileURL(parser).href);
  try {
    const [aborted, next] = await Promise.allSettled([worker.parse("abort"), worker.parse("fine")]);
    assert.equal(aborted.status === "rejected" && (aborted.reason as { code: string }).code, "out-of-memory");
    assert.equal(next.status, "fulfilled");
  } finally {
    worker.terminate();
  }
});
