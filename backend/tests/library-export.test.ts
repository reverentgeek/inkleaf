import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  IMPORT_REQUEST_LIMIT_BYTES,
  bodyDigest,
  importRequestBytes,
  manifestEntry,
  sameOversizedNotes,
  type LibraryExportPreflight,
  validateLibraryManifest,
  type LibraryExportJob,
  type LibraryExportPage,
  type LibraryExportRecord,
} from "@inkleaf/library-archive";
import { libraryRoundTripFixtures } from "@inkleaf/library-archive/fixtures";

// A file-backed store lets a second connection write while an export runs.
const dir = mkdtempSync(join(tmpdir(), "inkleaf-export-"));
Object.assign(process.env, {
  SQLITE_PATH: join(dir, "export.db"),
  MONGODB_URI: "",
  OPENAI_API_KEY: "",
  VOYAGE_API_KEY: "",
});
const { app } = await import("../src/app.js");
const { getSqlite, closeSqlite, setSyncState } = await import(
  "../src/db/sqlite.js"
);
const notesService = await import("../src/services/notes.service.js");
const { exportSettings, activeExportJobs } = await import(
  "../src/services/library-export.service.js"
);
const defaults = { ...exportSettings };

let server: Server;
let base: string;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}/api/library`;
});
after(() => {
  server.close();
  closeSqlite();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  Object.assign(exportSettings, defaults);
  getSqlite().exec("DELETE FROM notes");
  assert.equal(activeExportJobs(), 0, "a test leaked an export job");
});

function request(path: string, method = "GET", body?: unknown) {
  return fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function start(includeTrash: boolean): Promise<LibraryExportJob> {
  const response = await request("/exports", "POST", { includeTrash });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json() as Promise<LibraryExportJob>;
}

async function page(id: string, cursor: string) {
  return request(`/exports/${id}?cursor=${cursor}`);
}

async function drain(job: LibraryExportJob) {
  const notes: LibraryExportRecord[] = [];
  const pages: number[] = [];
  let cursor: string | null = job.cursor;
  while (cursor !== null) {
    const response = await page(job.id, cursor);
    assert.equal(response.status, 200);
    const body = (await response.json()) as LibraryExportPage;
    notes.push(...body.notes);
    pages.push(body.notes.length);
    cursor = body.nextCursor;
  }
  // The job stays until the client releases it, so a lost final reply can
  // be retried.
  assert.equal((await request(`/exports/${job.id}`, "DELETE")).status, 204);
  return { notes, pages };
}

function tempTables() {
  return (
    getSqlite()
      .prepare(
        "SELECT COUNT(*) AS c FROM temp.sqlite_master WHERE name LIKE 'library_export_%'",
      )
      .get() as { c: number }
  ).c;
}

async function entries(notes: LibraryExportRecord[]) {
  return Promise.all(
    notes.map(async (n) =>
      manifestEntry(n, await bodyDigest(Buffer.from(n.markdown))),
    ),
  );
}

async function create(title: string, markdown: string, tags: string[] = []) {
  return notesService.createNote({ title, markdown, tags, notebookId: "default" });
}

test("exports exact bodies of active notes and excludes everything else", async () => {
  const created = [];
  for (const fixture of libraryRoundTripFixtures)
    created.push(await create(fixture.title, fixture.markdown, fixture.tags));
  const trashed = await create("In Trash", "Recoverable\n");
  await notesService.deleteNote(trashed._id);
  const purged = await create("Purging", "Gone soon\n");
  await notesService.deleteNote(purged._id);
  await notesService.purgeNote(purged._id);
  // History, sync metadata and embedding work stay out of every archive.
  await notesService.updateNote(created[0]._id, { markdown: "Revised\n" });
  await notesService.updateNote(created[0]._id, {
    markdown: libraryRoundTripFixtures[0].markdown,
  });
  setSyncState("remote_identity", "mongodb://secret@example/inkleaf");

  const job = await start(false);
  assert.deepEqual(job.counts, {
    active: created.length,
    trash: 0,
    total: created.length,
  });
  assert.equal(job.includesTrash, false);
  assert.equal(job.unsynced, created.length);
  assert.equal(
    job.bodyBytes,
    libraryRoundTripFixtures.reduce(
      (sum, f) => sum + Buffer.byteLength(f.markdown),
      0,
    ),
  );
  const { notes } = await drain(job);
  assert.equal(tempTables(), 0);
  assert.deepEqual(
    notes.map((n) => n.id),
    created.map((n) => n._id),
    "ordered by creation",
  );
  for (const [index, fixture] of libraryRoundTripFixtures.entries()) {
    const note = notes[index];
    assert.deepEqual(Object.keys(note).sort(), [
      "createdAt",
      "deletedAt",
      "id",
      "markdown",
      "notebookId",
      "tags",
      "title",
      "updatedAt",
    ]);
    assert.equal(note.markdown, fixture.markdown, fixture.name);
    assert.equal(note.title, fixture.title);
    assert.deepEqual(note.tags, fixture.tags);
    assert.equal(note.deletedAt, null);
  }
  const serialized = JSON.stringify(notes);
  for (const excluded of ["Recoverable", "Gone soon", "Revised", "secret"])
    assert.ok(!serialized.includes(excluded), excluded);
  assert.equal(
    validateLibraryManifest({
      format: "inkleaf-library",
      version: 1,
      exportedAt: job.snapshotAt,
      includesTrash: false,
      notes: await entries(notes),
    }).ok,
    true,
  );
});

test("Trash is opt-in, carries deletedAt and never includes pending purges", async () => {
  const active = await create("Active", "a");
  const trashed = await create("Trashed", "t");
  await notesService.deleteNote(trashed._id);
  const purged = await create("Purged", "p");
  await notesService.deleteNote(purged._id);
  await notesService.purgeNote(purged._id);
  // A legacy deletion marker without a timestamp still reads as Trash.
  const legacy = await create("Legacy", "l");
  getSqlite()
    .prepare("UPDATE notes SET deleted = 1, deleted_at = NULL WHERE id = ?")
    .run(legacy._id);

  const job = await start(true);
  assert.deepEqual(job.counts, { active: 1, trash: 2, total: 3 });
  const { notes } = await drain(job);
  const byId = new Map(notes.map((n) => [n.id, n]));
  assert.equal(byId.size, 3);
  assert.equal(byId.get(active._id)?.deletedAt, null);
  assert.match(byId.get(trashed._id)?.deletedAt ?? "", /Z$/);
  assert.equal(
    byId.get(legacy._id)?.deletedAt,
    byId.get(legacy._id)?.updatedAt,
  );
  assert.ok(!byId.has(purged._id));

  for (const invalid of [{}, { includeTrash: "yes" }, { includeTrash: true, x: 1 }]) {
    const response = await request("/exports", "POST", invalid);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "INVALID_REQUEST");
  }
});

test("every exported note belongs to the snapshot despite concurrent writes", async () => {
  const a = await create("Alpha", "alpha v1\n");
  const b = await create("Beta", "beta v1\n");
  const c = await create("Gamma", "gamma v1\n");
  exportSettings.pageNotes = 1;

  // Another connection holds an uncommitted write while the snapshot starts.
  const other = new DatabaseSync(process.env.SQLITE_PATH!);
  other.exec("PRAGMA busy_timeout = 1000");
  other.exec("BEGIN IMMEDIATE");
  other
    .prepare("UPDATE notes SET markdown = 'uncommitted' WHERE id = ?")
    .run(a._id);
  const job = await start(true);
  other.exec("COMMIT");

  // Read the first page, then change the library: a local edit, a trash
  // move, a new note and a sync pull writing a newer remote version.
  const first = (await (await page(job.id, job.cursor)).json()) as LibraryExportPage;
  await notesService.updateNote(b._id, { markdown: "beta v2\n" });
  await notesService.deleteNote(c._id);
  await create("Delta", "created after the snapshot");
  other
    .prepare(
      "UPDATE notes SET markdown = 'pulled from Atlas', updated_at = updated_at + 1000 WHERE id = ?",
    )
    .run(b._id);
  other.close();
  let cursor = first.nextCursor;
  const notes = [...first.notes];
  while (cursor) {
    const next = (await (await page(job.id, cursor)).json()) as LibraryExportPage;
    notes.push(...next.notes);
    cursor = next.nextCursor;
  }
  assert.equal((await request(`/exports/${job.id}`, "DELETE")).status, 204);

  assert.deepEqual(
    notes.map((n) => [n.title, n.markdown, n.deletedAt]),
    [
      ["Alpha", "alpha v1\n", null],
      ["Beta", "beta v1\n", null],
      ["Gamma", "gamma v1\n", null],
    ],
  );
  for (const [note, original] of [
    [notes[0], a],
    [notes[1], b],
    [notes[2], c],
  ] as const) {
    assert.equal(note.updatedAt, original.updatedAt);
    assert.ok(note.updatedAt <= job.snapshotAt);
  }
});

test("pages are bounded, read once in order, and kept until released", async () => {
  for (let i = 0; i < 5; i++) await create(`Note ${i}`, `body ${i}`);
  await create("Large A", "x".repeat(3000));
  await create("Large B", "y".repeat(3000));
  exportSettings.pageNotes = 2;
  exportSettings.pageBytes = 2500;

  const job = await start(false);
  const first = (await (await page(job.id, job.cursor)).json()) as LibraryExportPage;
  assert.equal(first.notes.length, 2);
  // A lost reply can be retried with the same cursor.
  assert.deepEqual(await (await page(job.id, job.cursor)).json(), first);
  // Skipping ahead or rereading an older page is refused.
  assert.equal((await page(job.id, "5")).status, 409);
  const second = (await (await page(job.id, first.nextCursor!)).json()) as LibraryExportPage;
  assert.equal((await page(job.id, job.cursor)).status, 409);
  assert.equal((await page(job.id, "abc")).status, 400);
  assert.equal((await request(`/exports/${job.id}`)).status, 400);

  const sizes = [first.notes.length, second.notes.length];
  let cursor = second.nextCursor!;
  let previous = cursor;
  let last: LibraryExportPage | undefined;
  while (cursor) {
    last = (await (await page(job.id, cursor)).json()) as LibraryExportPage;
    sizes.push(last.notes.length);
    previous = cursor;
    cursor = last.nextCursor!;
  }
  // Large bodies get their own page even though two rows would fit by count.
  assert.deepEqual(sizes, [2, 2, 1, 1, 1]);
  // The final page stays available for a retry until DELETE.
  assert.equal(activeExportJobs(), 1);
  assert.deepEqual(await (await page(job.id, previous)).json(), last);
  assert.equal((await page(job.id, "7")).status, 409, "nothing after the end");
  assert.equal((await request(`/exports/${job.id}`, "DELETE")).status, 204);
  assert.equal(activeExportJobs(), 0);
  assert.equal(tempTables(), 0);
  const gone = await page(job.id, previous);
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).code, "EXPORT_NOT_FOUND");
  assert.equal((await request("/exports/not-an-id?cursor=0")).status, 404);
});

test("an empty library exports an empty snapshot", async () => {
  const job = await start(true);
  assert.deepEqual(job.counts, { active: 0, trash: 0, total: 0 });
  const { notes, pages } = await drain(job);
  assert.deepEqual([notes, pages], [[], [0]]);
});

test("idle and old jobs expire, cancellation releases, and concurrency is bounded", async () => {
  await create("One", "1");
  let now = Date.now();
  exportSettings.now = () => now;

  const idle = await start(false);
  assert.equal(Date.parse(idle.expiresAt), now + exportSettings.idleMs);
  now += exportSettings.idleMs;
  assert.equal((await page(idle.id, idle.cursor)).status, 404);
  assert.equal(tempTables(), 0);

  exportSettings.pageNotes = 1;
  await create("Two", "2");
  const old = await start(false);
  now += exportSettings.idleMs - 1;
  assert.equal((await page(old.id, old.cursor)).status, 200, "refreshes idle time");
  now += exportSettings.idleMs - 1;
  assert.equal((await page(old.id, old.cursor)).status, 200, "retry still allowed");
  now += exportSettings.idleMs;
  assert.equal((await page(old.id, "1")).status, 404, "idle after a page");

  // Two jobs mid-stream fill capacity, so a third is refused.
  const first = await start(false);
  const second = await start(true);
  assert.equal((await page(first.id, first.cursor)).status, 200);
  assert.equal((await page(second.id, second.cursor)).status, 200);
  const busy = await request("/exports", "POST", { includeTrash: false });
  assert.equal(busy.status, 429);
  assert.equal((await busy.json()).code, "EXPORT_BUSY");
  assert.equal((await request(`/exports/${first.id}`, "DELETE")).status, 204);
  assert.equal((await request(`/exports/${first.id}`, "DELETE")).status, 204);
  assert.equal((await page(first.id, "0")).status, 404);

  exportSettings.idleMs = 60 * 60_000;
  const third = await start(false);
  now += exportSettings.maxAgeMs;
  assert.equal((await page(third.id, "0")).status, 404, "maximum age");
  assert.equal((await page(second.id, "1")).status, 404);
  assert.equal(tempTables(), 0);
});

test("at capacity, the oldest job that never served a page is evicted", async () => {
  await create("One", "1");
  await create("Two", "2");
  exportSettings.pageNotes = 1;
  let now = Date.now();
  exportSettings.now = () => now;

  // One job mid-stream and one never read: the unread one makes room.
  const streaming = await start(false);
  assert.equal((await page(streaming.id, streaming.cursor)).status, 200);
  now += 1;
  const abandoned = await start(false);
  now += 1;
  const replacement = await start(false);
  assert.equal((await page(abandoned.id, abandoned.cursor)).status, 404);
  assert.equal((await page(streaming.id, "1")).status, 200, "mid-stream job kept");
  assert.equal(activeExportJobs(), 2);
  assert.equal(tempTables(), 2);

  // Two unread jobs: the older goes, whichever was created first.
  assert.equal((await request(`/exports/${streaming.id}`, "DELETE")).status, 204);
  now += 1;
  const newer = await start(true);
  now += 1;
  const latest = await start(false);
  assert.equal((await page(replacement.id, replacement.cursor)).status, 404);
  assert.equal((await page(newer.id, newer.cursor)).status, 200);
  assert.equal((await page(latest.id, latest.cursor)).status, 200);

  // An empty library's job has served its only page, so it isn't evicted.
  for (const job of [newer, latest])
    assert.equal((await request(`/exports/${job.id}`, "DELETE")).status, 204);
  getSqlite().exec("DELETE FROM notes");
  const emptyA = await start(false);
  const emptyB = await start(false);
  assert.equal((await page(emptyA.id, emptyA.cursor)).status, 200);
  assert.equal((await page(emptyB.id, emptyB.cursor)).status, 200);
  assert.equal((await request("/exports", "POST", { includeTrash: false })).status, 429);
  for (const job of [emptyA, emptyB])
    assert.equal((await request(`/exports/${job.id}`, "DELETE")).status, 204);
  assert.equal(tempTables(), 0);
});

test("oversized libraries fail before any page and a restart discards jobs", async () => {
  await create("One", "1");
  await create("Two", "22");
  exportSettings.maxNotes = 1;
  // With almost no TEMP space, a copy would fail as disk full. A 413 shows
  // the limits were checked before copying anything.
  getSqlite().exec("PRAGMA temp.max_page_count = 2");
  const tooMany = await request("/exports", "POST", { includeTrash: false });
  assert.equal(tooMany.status, 413);
  assert.deepEqual(await tooMany.json(), {
    error: "This library is larger than one archive supports.",
    code: "EXPORT_TOO_LARGE",
    counts: { active: 2, trash: 0, total: 2 },
    bodyBytes: 3,
    limits: { maxNotes: 1, maxBodyBytes: exportSettings.maxBodyBytes },
  });
  exportSettings.maxNotes = defaults.maxNotes;
  exportSettings.maxBodyBytes = 2;
  assert.equal(
    (await request("/exports", "POST", { includeTrash: false })).status,
    413,
  );
  assert.equal(tempTables(), 0);
  exportSettings.maxBodyBytes = defaults.maxBodyBytes;

  // Within the limits, the copy itself runs out of space.
  await create("Big", "z".repeat(200_000));
  const full = await request("/exports", "POST", { includeTrash: false });
  assert.equal(full.status, 507);
  assert.equal((await full.json()).code, "EXPORT_NO_SPACE");
  assert.equal(activeExportJobs(), 0);
  getSqlite().exec("PRAGMA temp.max_page_count = 1073741823");
  assert.equal(tempTables(), 0);

  const job = await start(false);
  assert.equal(tempTables(), 1);
  closeSqlite();
  getSqlite();
  assert.equal(tempTables(), 0);
  assert.equal((await page(job.id, job.cursor)).status, 404);
});

test("empty notebooks export as default and impossible dates name the note", async () => {
  const blank = await create("Blank notebook", "b");
  getSqlite().prepare("UPDATE notes SET notebook_id = '' WHERE id = ?").run(blank._id);
  const { notes } = await drain(await start(false));
  assert.equal(notes[0].notebookId, "default");
  assert.equal(
    validateLibraryManifest({
      format: "inkleaf-library",
      version: 1,
      exportedAt: new Date().toISOString(),
      includesTrash: false,
      notes: await entries(notes),
    }).ok,
    true,
  );

  const future = await create("Far future", "f");
  getSqlite()
    .prepare("UPDATE notes SET updated_at = ? WHERE id = ?")
    .run(253_402_300_800_000, future._id);
  const response = await request("/exports", "POST", { includeTrash: false });
  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.code, "EXPORT_INVALID_NOTE");
  assert.equal(body.noteId, future._id);
  assert.match(body.error, /“Far future”/);
  assert.equal(tempTables(), 0);

  // A trashed note outside the export doesn't block it.
  await notesService.deleteNote(future._id);
  getSqlite()
    .prepare("UPDATE notes SET deleted_at = ? WHERE id = ?")
    .run(-62_167_219_200_001, future._id);
  await drain(await start(false));
  assert.equal(
    (await request("/exports", "POST", { includeTrash: true })).status,
    422,
  );
});

test("job creation and the preflight list notes too large to import, by the shared rule", async () => {
  const small = await create("Small", "fits");
  const base = (await drain(await start(false))).notes[0];
  const room = IMPORT_REQUEST_LIMIT_BYTES - importRequestBytes({ ...base, markdown: "" });
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at) VALUES (?, ?, ?, '[]', 'default', ?, ?, ?, ?)",
  );
  const row = (id: string, title: string, markdown: string, deleted = 0) =>
    insert.run(id, title, markdown, Date.parse(base.createdAt), Date.parse(base.updatedAt), deleted, deleted ? Date.now() : null);
  // Same title length as "Small", so the fixed overhead matches.
  row("a".repeat(24), "Fits!", "x".repeat(room));
  row("b".repeat(24), "Large", "x".repeat(room + 1));
  // Under 5 MB as UTF-8, but each line break doubles in JSON.
  row("c".repeat(24), "Lines", "\n".repeat(Math.ceil(room / 2) + 1));
  row("d".repeat(24), "Trash", "y".repeat(room + 10), 1);

  // The read-only preflight reports the same set and creates no job.
  const before = getSqlite()
    .prepare("SELECT count(*) AS n FROM temp.sqlite_master")
    .get() as { n: number };
  const preflight = await request("/preflight?includeTrash=false");
  assert.equal(preflight.status, 200);
  assert.equal(preflight.headers.get("cache-control"), "no-store");
  const report = (await preflight.json()) as LibraryExportPreflight;
  assert.equal(activeExportJobs(), 0);
  assert.deepEqual(
    getSqlite().prepare("SELECT count(*) AS n FROM temp.sqlite_master").get(),
    before,
  );
  for (const bad of ["", "?includeTrash=1", "?includeTrash=TRUE", "?includeTrash=true&includeTrash=false"])
    assert.equal((await request("/preflight" + bad)).status, 400, bad);

  const active = await start(false);
  assert.deepEqual(report, { includesTrash: false, tooLargeToImport: active.tooLargeToImport });
  assert.ok(sameOversizedNotes(report.tooLargeToImport, active.tooLargeToImport));
  assert.deepEqual(active.tooLargeToImport.ids, ["b".repeat(24), "c".repeat(24)]);
  assert.equal(active.tooLargeToImport.count, 2);
  assert.deepEqual(
    active.tooLargeToImport.notes.map((n) => [n.id, n.title, n.bodyBytes, n.requestBytes]),
    [
      ["c".repeat(24), "Lines", Math.ceil(room / 2) + 1, IMPORT_REQUEST_LIMIT_BYTES - room + 2 * (Math.ceil(room / 2) + 1)],
      ["b".repeat(24), "Large", room + 1, IMPORT_REQUEST_LIMIT_BYTES + 1],
    ].sort((x, y) => (y[3] as number) - (x[3] as number)),
  );
  assert.ok(Math.ceil(room / 2) + 1 < IMPORT_REQUEST_LIMIT_BYTES);
  // Oversized notes are still exported in full.
  const { notes } = await drain(active);
  assert.equal(notes.find((n) => n.title === "Large")?.markdown.length, room + 1);
  const withTrash = await start(true);
  assert.equal(withTrash.tooLargeToImport.count, 3);
  assert.ok(!sameOversizedNotes(report.tooLargeToImport, withTrash.tooLargeToImport));
  const trashReport = (await (await request("/preflight?includeTrash=true")).json()) as LibraryExportPreflight;
  assert.deepEqual(trashReport.tooLargeToImport, withTrash.tooLargeToImport);
  assert.equal(withTrash.tooLargeToImport.notes[0].title, "Trash");
  await drain(withTrash);
  assert.ok(small);
});

test("SQLite sizes escaped bodies exactly as the shared rule does", async () => {
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const hostile =
    'NUL\u0000 DEL\u007f C1\u0085 \u0001\u001f "quoted" back\\slash \r\n\t\b\f LS\u2028 PS\u2029 ' +
    "😀👩‍👩‍👧 果樹園 ябълка \ufeff\ufffd";
  const fields = {
    title: 'Ti\u0007tle "q" \\ 果',
    tags: ["tag/\u0002", "кирилица"],
    notebookId: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: null,
  };
  const ids = ["1".repeat(24), "2".repeat(24), "3".repeat(24)];
  const exact = (id: string, markdown: string) =>
    importRequestBytes({ id, ...fields, notebookId: "default", markdown });
  // Pad so the first note sits exactly at the limit and the others one and
  // many bytes over.
  const pad = IMPORT_REQUEST_LIMIT_BYTES - exact(ids[0], hostile.repeat(1000));
  const bodies = [0, 1, 100_000].map((extra) => hostile.repeat(1000) + "x".repeat(pad + extra));
  bodies.forEach((body, i) =>
    insert.run(ids[i], fields.title, body, JSON.stringify(fields.tags), "",
      Date.parse(fields.createdAt), Date.parse(fields.updatedAt)),
  );
  const job = await start(false);
  const { notes } = await drain(job);
  const records = new Map(notes.map((n) => [n.id, n]));
  assert.equal(importRequestBytes(records.get(ids[0])!), IMPORT_REQUEST_LIMIT_BYTES);
  assert.deepEqual(
    job.tooLargeToImport.notes.map((n) => [n.id, n.requestBytes, n.bodyBytes]),
    [ids[2], ids[1]].map((id) => [
      id,
      importRequestBytes(records.get(id)!),
      Buffer.byteLength(records.get(id)!.markdown),
    ]),
  );
  assert.equal(job.tooLargeToImport.notes[1].requestBytes, IMPORT_REQUEST_LIMIT_BYTES + 1);
});

test("export routes never log note content", async () => {
  const secret = "SECRET-BODY-" + Math.random();
  await create(secret, secret);
  const logged: unknown[] = [];
  const methods = ["log", "info", "warn", "error"] as const;
  const originals = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (...args: unknown[]) => void logged.push(args);
  try {
    await drain(await start(true));
    await request("/exports", "POST", { includeTrash: 1 });
  } finally {
    methods.forEach((m, i) => (console[m] = originals[i]));
  }
  assert.ok(!JSON.stringify(logged).includes("SECRET-BODY"));
});
