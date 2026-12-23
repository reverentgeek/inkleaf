import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  IMPORT_CHUNK_BYTES,
  MAX_NOTE_BYTES,
  NOTE_REQUEST_CONTENT_TYPE,
  encodeNoteRequest,
  fitsImportRequest,
  importChunkCount,
  importFingerprint,
  type LibraryExportRecord,
  type LibraryImportJobEntry,
  type LibraryImportNote,
  type LibraryImportPreviewResponse,
  type LibraryImportReceipt,
  type LibraryImportStatus,
} from "@inkleaf/library-archive";
import { largeNoteFixtures } from "@inkleaf/library-archive/fixtures";
import { parseNoteLinks } from "@inkleaf/note-links";

const dir = mkdtempSync(join(tmpdir(), "inkleaf-import-"));
Object.assign(process.env, {
  SQLITE_PATH: join(dir, "import.db"),
  MONGODB_URI: "",
  OPENAI_API_KEY: "",
  VOYAGE_API_KEY: "",
});
const { app } = await import("../src/app.js");
const { getSqlite, closeSqlite } = await import("../src/db/sqlite.js");
const notesService = await import("../src/services/notes.service.js");
const importService = await import("../src/services/library-import.service.js");
const { importSettings, activeImportJobs, stagedImportRows } = importService;
const defaults = { ...importSettings };

let server: Server;
let root: string;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  // Some tests parse large notes on this thread. On a slow machine that
  // outlasts the idle limit, and the next request would reuse a connection
  // the server is about to close.
  server.keepAliveTimeout = 0;
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  root = `http://127.0.0.1:${address.port}/api`;
});
after(() => {
  server.close();
  closeSqlite();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  Object.assign(importSettings, defaults);
  for (const id of jobsOpened.splice(0)) importService.cancelImport(id);
  const db = getSqlite();
  db.exec("DELETE FROM library_import_receipts; DELETE FROM notes;");
  assert.equal(activeImportJobs(), 0, "a test leaked an import job");
  assert.equal(stagedImportRows(), 0, "a test leaked staged rows");
});

const jobsOpened: string[] = [];

function call(path: string, method = "GET", body?: unknown) {
  return fetch(root + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const hex = (n: number) => n.toString(16).padStart(24, "0");
const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const T0 = "2026-03-01T00:00:00.000Z";

function rec(n: number, title: string, markdown: string, extra: Partial<LibraryExportRecord> = {}): LibraryExportRecord {
  return {
    id: hex(n),
    title,
    markdown,
    tags: [],
    notebookId: "default",
    createdAt: T0,
    updatedAt: "2026-03-02T00:00:00.000Z",
    deletedAt: null,
    ...extra,
  };
}

function asImportNote(r: LibraryExportRecord): LibraryImportNote {
  const bytes = Buffer.from(r.markdown, "utf8");
  return { ...r, bytes: bytes.length, sha256: sha(bytes) };
}

function targetsOf(markdown: string): string[] {
  return [
    ...new Set(
      parseNoteLinks(markdown)
        .filter((o) => o.kind === "bound" && o.targetId)
        .map((o) => o.targetId!),
    ),
  ];
}

async function preview(records: LibraryExportRecord[]): Promise<LibraryImportPreviewResponse> {
  const notes = records.map((r) => {
    const { markdown, ...rest } = asImportNote(r);
    return { ...rest, targets: targetsOf(markdown) };
  });
  const response = await call("/library/imports/preview", "POST", { notes });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<LibraryImportPreviewResponse>;
}

type Decision = "import" | "reuse" | "skip";

async function openJob(
  records: LibraryExportRecord[],
  view: LibraryImportPreviewResponse,
  decide: (r: LibraryExportRecord, status: string) => Decision = (_r, status) =>
    status === "exact" ? "reuse" : "import",
) {
  const id = randomBytes(16).toString("hex");
  const entries: LibraryImportJobEntry[] = [];
  for (const r of records) {
    const result = view.notes.find((n) => n.id === r.id)!;
    const action = decide(r, result.status);
    if (action === "skip") continue;
    const note = asImportNote(r);
    entries.push({
      id: r.id,
      action,
      fingerprint: await importFingerprint(note),
      bytes: note.bytes,
      upload: action === "reuse" ? null : fitsImportRequest(r) ? "batch" : "chunks",
      observed: {
        status: result.status,
        localId: result.local?.id ?? null,
        localUpdatedAt: result.local?.updatedAt ?? null,
        placeholder: action === "import" ? result.placeholder : null,
      },
    });
  }
  const request = { id, exportedAt: "2026-03-03T00:00:00.000Z", receiptSeq: view.receiptSeq, entries };
  const response = await call("/library/imports", "POST", request);
  assert.equal(response.status, 201, await response.clone().text());
  jobsOpened.push(id);
  return { id, entries, request };
}

async function putChunk(id: string, noteId: string, index: number, data: Uint8Array) {
  return fetch(`${root}/library/imports/${id}/notes/${noteId}/chunks/${index}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: data as BodyInit,
  });
}

async function upload(
  id: string,
  records: LibraryExportRecord[],
  entries: LibraryImportJobEntry[],
  options: { skipChunk?: [string, number]; corrupt?: [string, number] } = {},
) {
  const imported = records.filter((r) => entries.find((e) => e.id === r.id)?.action === "import");
  const batch = imported.filter((r) => fitsImportRequest(r)).map(asImportNote);
  if (batch.length) {
    const response = await call(`/library/imports/${id}/batches/0`, "PUT", { notes: batch });
    assert.equal(response.status, 200, await response.clone().text());
  }
  for (const r of imported.filter((x) => !fitsImportRequest(x))) {
    const { markdown, ...header } = asImportNote(r);
    const head = await call(`/library/imports/${id}/notes/${r.id}`, "PUT", header);
    assert.equal(head.status, 200, await head.clone().text());
    const bytes = Buffer.from(markdown, "utf8");
    for (let i = 0; i < importChunkCount(bytes.length); i++) {
      if (options.skipChunk?.[0] === r.id && options.skipChunk[1] === i) continue;
      const chunk = Buffer.from(bytes.subarray(i * IMPORT_CHUNK_BYTES, (i + 1) * IMPORT_CHUNK_BYTES));
      if (options.corrupt?.[0] === r.id && options.corrupt[1] === i) chunk[10] ^= 1;
      const response = await putChunk(id, r.id, i, chunk);
      assert.equal(response.status, 200, await response.clone().text());
    }
  }
}

async function commit(id: string) {
  return call(`/library/imports/${id}/commit`, "POST");
}

async function importAll(
  records: LibraryExportRecord[],
  decide?: (r: LibraryExportRecord, status: string) => Decision,
) {
  const view = await preview(records);
  const job = await openJob(records, view, decide);
  await upload(job.id, records, job.entries);
  const response = await commit(job.id);
  assert.equal(response.status, 200, await response.clone().text());
  return { view, job, receipt: (await response.json()) as LibraryImportReceipt };
}

function row(id: string) {
  return getSqlite().prepare("SELECT * FROM notes WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
}
const noteCount = () =>
  (getSqlite().prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n;

// A linked library: a cycle, a self-link, links inside code and an external
// URL that must stay untouched, a trashed note and a link to a note the
// archive doesn't include.
const A = 1, B = 2, C = 3, MISSING = 4;
const link = (label: string, n: number) => `[${label}](inkleaf:note/${hex(n)})`;
function linked(): LibraryExportRecord[] {
  return [
    rec(A, "Orchard", [
      `# Orchard`,
      ``,
      `See ${link("Pears", B)} and ${link("this note", A)}.`,
      `Lost: ${link("Gone", MISSING)}.`,
      "Inline `" + link("code", B) + "` stays.",
      "",
      "```",
      link("Fenced", B),
      "```",
      "",
      `[External](https://example.com/inkleaf:note/${hex(B)})`,
      "",
    ].join("\n")),
    rec(B, "Pears", `Back to ${link("Orchard", A)}.\r\n`, { tags: ["garden/pears"] }),
    rec(C, "Binned", `Trashed links to ${link("Pears", B)} zzzbinnedword\n`, {
      deletedAt: "2026-03-02T00:00:00.000Z",
    }),
  ];
}

test("preview compares metadata only and writes nothing", async () => {
  const local = await notesService.createNote({ title: "Orchard", markdown: "Mine", tags: [], notebookId: "default" });
  const db = getSqlite();
  const snapshot = () =>
    db
      .prepare(
        `SELECT total_changes() AS changes,
          (SELECT COUNT(*) FROM notes) AS notes,
          (SELECT COUNT(*) FROM note_revisions) AS revisions,
          (SELECT COUNT(*) FROM notes_fts) AS fts,
          (SELECT COUNT(*) FROM link_index_state) AS state,
          (SELECT COUNT(*) FROM sync_state) AS sync,
          (SELECT COUNT(*) FROM library_import_receipts) AS receipts,
          (SELECT COUNT(*) FROM temp.sqlite_master) AS temp`,
      )
      .get();
  const before = snapshot();
  const view = await preview(linked());
  assert.deepEqual(snapshot(), before);
  assert.equal(activeImportJobs(), 0);
  assert.deepEqual(view.notes.map((n) => n.status), ["new", "new", "new"]);
  // A same-title local note is a warning only.
  assert.equal(view.notes[0].sameTitle, 1);
  assert.equal(view.notes[1].sameTitle, 0);
  assert.deepEqual(view.placeholders, {});
  assert.ok(local);
  // Invalid previews are rejected without effects.
  for (const bad of [{}, { notes: [] }, { notes: [{ id: "x" }] }])
    assert.equal((await call("/library/imports/preview", "POST", bad)).status, 400);
});

test("an import allocates fresh IDs, rewrites only internal destinations and keeps Trash recoverable", async () => {
  // An unrelated local note already uses the missing target's ID.
  getSqlite()
    .prepare(
      "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'Unrelated', 'x', '[]', 'default', 1, 1)",
    )
    .run(hex(MISSING));
  const records = linked();
  const { receipt } = await importAll(records);
  assert.equal(receipt.replayed, false);
  assert.deepEqual(receipt.counts, { imported: 3, active: 2, trash: 1, reused: 0, placeholders: 1 });
  const a = receipt.idMap[hex(A)].localId;
  const b = receipt.idMap[hex(B)].localId;
  const c = receipt.idMap[hex(C)].localId;
  const placeholder = receipt.idMap[hex(MISSING)];
  for (const id of [a, b, c]) assert.ok(![hex(A), hex(B), hex(C)].includes(id), "fresh IDs");
  assert.equal(placeholder.kind, "placeholder");
  assert.notEqual(placeholder.localId, hex(MISSING), "never the unrelated local note");
  assert.equal(row(placeholder.localId), undefined, "placeholders aren't notes");

  const orchard = row(a)!;
  assert.equal(
    orchard.markdown,
    records[0].markdown
      .replace(`(inkleaf:note/${hex(B)})`, `(inkleaf:note/${b})`)
      .replace(`(inkleaf:note/${hex(A)})`, `(inkleaf:note/${a})`)
      .replace(`(inkleaf:note/${hex(MISSING)})`, `(inkleaf:note/${placeholder.localId})`),
  );
  // Code and external URLs are untouched.
  assert.ok(String(orchard.markdown).includes("`" + link("code", B) + "`"));
  assert.ok(String(orchard.markdown).includes("```\n" + link("Fenced", B) + "\n```"));
  assert.ok(String(orchard.markdown).includes(`https://example.com/inkleaf:note/${hex(B)}`));
  assert.equal(row(b)!.markdown, `Back to [Orchard](inkleaf:note/${a}).\r\n`);
  assert.equal(row(b)!.tags, JSON.stringify(["garden/pears"]));
  assert.equal(row(a)!.created_at, Date.parse(T0));

  // Dirty, never purge-pending, link indexing queued, embeddings requested.
  for (const id of [a, b, c]) {
    const r = row(id)!;
    assert.equal(r.dirty, 1);
    assert.equal(r.purge_pending, 0);
    assert.equal(r.embedding_pending, 1);
    assert.equal(r.updated_at, Date.parse(receipt.committedAt));
    const state = getSqlite().prepare("SELECT pending FROM link_index_state WHERE source_id = ?").get(id) as { pending: number };
    assert.equal(state.pending, 1);
  }
  // Imported Trash stays in Trash and out of search.
  const binned = row(c)!;
  assert.equal(binned.deleted, 1);
  assert.equal(binned.deleted_at, Date.parse("2026-03-02T00:00:00.000Z"));
  const found = (await (await call("/search?q=zzzbinnedword")).json()) as unknown[];
  assert.deepEqual(found, []);
  assert.equal(
    (getSqlite().prepare("SELECT COUNT(*) AS n FROM note_revisions").get() as { n: number }).n,
    0,
    "inserts capture no revisions",
  );
  // The receipt holds metadata and the ID map, never bodies.
  const stored = JSON.stringify(
    getSqlite().prepare("SELECT * FROM library_import_entries").all(),
  ) + JSON.stringify(getSqlite().prepare("SELECT * FROM library_import_receipts").all());
  assert.ok(!stored.includes("Orchard") && !stored.includes("Back to"));
});

test("a second import of the same archive offers reuse and creates nothing", async () => {
  const records = linked();
  const first = await importAll(records);
  const before = noteCount();
  const view = await preview(records);
  assert.deepEqual(view.notes.map((n) => [n.status, n.match]), [
    ["exact", "receipt"],
    ["exact", "receipt"],
    ["exact", "receipt"],
  ]);
  assert.equal(view.notes[0].local?.id, first.receipt.idMap[hex(A)].localId);
  // Where the earlier import pointed each target, for reuse flags.
  assert.deepEqual(view.notes[0].previousTargets, {
    [hex(A)]: first.receipt.idMap[hex(A)].localId,
    [hex(B)]: first.receipt.idMap[hex(B)].localId,
    [hex(MISSING)]: first.receipt.idMap[hex(MISSING)].localId,
  });
  assert.deepEqual(view.placeholders, { [hex(MISSING)]: first.receipt.idMap[hex(MISSING)].localId });
  const job = await openJob(records, view);
  const response = await commit(job.id);
  assert.equal(response.status, 200);
  const receipt = (await response.json()) as LibraryImportReceipt;
  assert.equal(noteCount(), before);
  assert.deepEqual(receipt.counts, { imported: 0, active: 0, trash: 0, reused: 3, placeholders: 0 });
  assert.equal(receipt.idMap[hex(B)].localId, first.receipt.idMap[hex(B)].localId);
});

test("a conflicting destination edit is divergent, and same-ID notes are compared by content", async () => {
  const records = linked();
  const first = await importAll(records);
  const b = first.receipt.idMap[hex(B)].localId;
  const saved = await notesService.getNoteById(b);
  assert.equal(await notesService.updateNote(b, { markdown: "Edited here" }, saved!.updatedAt) === "conflict", false);
  const view = await preview(records);
  assert.equal(view.notes[1].status, "divergent");
  assert.equal(view.notes[1].local?.id, b);
  assert.equal(view.notes[0].status, "exact");

  // Importing into the original library: same IDs, same content.
  getSqlite().exec("DELETE FROM library_import_receipts; DELETE FROM notes;");
  for (const r of records)
    getSqlite()
      .prepare(
        "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(r.id, r.title, r.markdown, JSON.stringify(r.tags), r.notebookId, Date.parse(r.createdAt), Date.parse(r.updatedAt), r.deletedAt ? 1 : 0, r.deletedAt ? Date.parse(r.deletedAt) : null);
  getSqlite().prepare("UPDATE notes SET title = 'Renamed' WHERE id = ?").run(hex(B));
  const original = await preview(records);
  assert.deepEqual(original.notes.map((n) => [n.status, n.match]), [
    ["exact", "same-id"],
    ["divergent", "same-id"],
    ["exact", "same-id"],
  ]);
  // Trash state is part of the content.
  getSqlite().prepare("UPDATE notes SET deleted = 0, deleted_at = NULL WHERE id = ?").run(hex(C));
  assert.equal((await preview(records)).notes[2].status, "divergent");
});

test("a preview that changed before commit returns 409 and imports nothing", async () => {
  const records = linked();
  const first = await importAll(records);
  const view = await preview(records);
  const job = await openJob(records, view);
  // Another device's edit arrives between preview and commit.
  getSqlite()
    .prepare("UPDATE notes SET markdown = 'Changed', updated_at = updated_at + 5 WHERE id = ?")
    .run(first.receipt.idMap[hex(B)].localId);
  const before = noteCount();
  const response = await commit(job.id);
  assert.equal(response.status, 409);
  const body = (await response.json()) as { code: string; notes: string[] };
  assert.equal(body.code, "IMPORT_STALE");
  assert.deepEqual(body.notes, [hex(B)]);
  assert.equal(noteCount(), before);
  // Final: a retry repeats the answer, and cancelling releases the job.
  assert.equal((await commit(job.id)).status, 409);
  assert.equal((await call(`/library/imports/${job.id}`, "DELETE")).status, 204);

  // A commit by another import also makes an open preview stale.
  const fresh = [rec(9, "Fresh", "Fresh body")];
  const staleView = await preview(fresh);
  const staleJob = await openJob(fresh, staleView);
  await importAll([rec(10, "Other", "Other body")]);
  await upload(staleJob.id, fresh, staleJob.entries);
  const again = await commit(staleJob.id);
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { reason: string }).reason, "another-import");
});

test("the reference large notes upload in 1 MiB chunks, verify and stay editable", async () => {
  const large = largeNoteFixtures();
  const records = large.map((f, i) => rec(20 + i, f.title, f.markdown));
  for (const [i, f] of large.entries()) {
    assert.equal(Buffer.byteLength(f.markdown), f.markdownBytes);
    assert.equal(fitsImportRequest(records[i]), false, f.name);
  }
  const view = await preview(records);
  const job = await openJob(records, view);
  // A large note can't arrive in a JSON batch.
  const wrong = await call(`/library/imports/${job.id}/batches/0`, "PUT", {
    notes: [asImportNote(rec(20, large[0].title, "short"))],
  });
  assert.equal(wrong.status, 400);
  await upload(job.id, records, job.entries, { skipChunk: [hex(21), 2] });

  // Retries: an identical chunk succeeds, different bytes conflict.
  const bytes = Buffer.from(large[0].markdown, "utf8");
  const first = bytes.subarray(0, IMPORT_CHUNK_BYTES);
  assert.equal((await putChunk(job.id, hex(20), 0, first)).status, 200);
  const altered = Buffer.from(first);
  altered[0] ^= 1;
  assert.equal((await putChunk(job.id, hex(20), 0, altered)).status, 409);
  // Wrong sizes and indexes are refused; a chunk over 1 MiB never parses.
  assert.equal((await putChunk(job.id, hex(20), 0, first.subarray(1))).status, 400);
  assert.equal((await putChunk(job.id, hex(20), 99, first)).status, 400);
  assert.equal((await putChunk(job.id, hex(20), 0, Buffer.alloc(IMPORT_CHUNK_BYTES + 1))).status, 413);

  // A missing chunk: the commit names it and publishes nothing.
  const incomplete = await commit(job.id);
  assert.equal(incomplete.status, 409);
  const missing = (await incomplete.json()) as { code: string; missing: LibraryImportStatus["missing"] };
  assert.equal(missing.code, "IMPORT_INCOMPLETE");
  assert.deepEqual(missing.missing, { notes: [], chunks: [{ id: hex(21), indexes: [2] }] });
  const status = (await (await call(`/library/imports/${job.id}`)).json()) as LibraryImportStatus;
  assert.equal(status.state, "uploading");
  assert.deepEqual(status.missing, missing.missing);
  assert.equal(noteCount(), 0);

  const second = Buffer.from(large[1].markdown, "utf8");
  assert.equal(
    (await putChunk(job.id, hex(21), 2, second.subarray(2 * IMPORT_CHUNK_BYTES, 3 * IMPORT_CHUNK_BYTES))).status,
    200,
  );
  const done = await commit(job.id);
  assert.equal(done.status, 200, await done.clone().text());
  const receipt = (await done.json()) as LibraryImportReceipt;
  for (const [i, f] of large.entries()) {
    const id = receipt.idMap[hex(20 + i)].localId;
    assert.equal(row(id)!.markdown, f.markdown, f.name);
  }
  assert.equal(stagedImportRows(), 0);

  // Both save afterwards: JSON when it fits, the framed request otherwise.
  const almost = receipt.idMap[hex(20)].localId;
  const short = receipt.idMap[hex(21)].localId;
  const almostNote = (await notesService.getNoteById(almost))!;
  const json = JSON.stringify({ title: almostNote.title, markdown: almostNote.markdown + "!", tags: [], notebookId: "default", expectedUpdatedAt: almostNote.updatedAt });
  assert.ok(Buffer.byteLength(json) <= 5 * 1024 * 1024);
  const saved = await fetch(`${root}/notes/${almost}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: json });
  assert.equal(saved.status, 200);
  const shortNote = (await notesService.getNoteById(short))!;
  const framed = await putNote(short, { title: shortNote.title, markdown: shortNote.markdown + "!", expectedUpdatedAt: shortNote.updatedAt });
  assert.equal(framed.status, 200, await framed.clone().text());
  assert.equal(row(short)!.markdown, large[1].markdown + "!");
});

function putNote(
  id: string,
  data: { title?: string; markdown: string; expectedUpdatedAt?: string; tags?: string[] },
  method = "PUT",
) {
  const { markdown, ...metadata } = data;
  return fetch(`${root}/notes${method === "POST" ? "" : "/" + id}`, {
    method,
    headers: { "Content-Type": NOTE_REQUEST_CONTENT_TYPE },
    body: encodeNoteRequest(metadata, Buffer.from(markdown, "utf8")) as BodyInit,
  });
}

test("framed saves keep every save rule: conflicts, missing notes, revisions and limits", async () => {
  const [, short] = largeNoteFixtures();
  const note = await notesService.createNote({ title: "Big", markdown: "Initial", tags: [], notebookId: "default" });
  getSqlite().prepare("UPDATE notes SET edit_window_start = NULL, dirty = 0, embedding_pending = 0 WHERE id = ?").run(note._id);
  const ok = await putNote(note._id, { markdown: short.markdown, expectedUpdatedAt: note.updatedAt });
  assert.equal(ok.status, 200);
  const saved = (await ok.json()) as { updatedAt: string; markdown: string };
  assert.equal(saved.markdown, short.markdown);
  assert.ok(saved.updatedAt > note.updatedAt);
  const r = row(note._id)!;
  assert.equal(r.dirty, 1);
  assert.equal(r.embedding_pending, 1);
  // The displaced version was captured in the same transaction.
  const revisions = getSqlite().prepare("SELECT markdown FROM note_revisions WHERE note_id = ?").all(note._id) as Array<{ markdown: string }>;
  assert.deepEqual(revisions.map((x) => x.markdown), ["Initial"]);
  // A stale base is a 409, a missing note a 404, and neither writes.
  assert.equal((await putNote(note._id, { markdown: "Stale", expectedUpdatedAt: note.updatedAt })).status, 409);
  assert.equal((await putNote(hex(999), { markdown: short.markdown, expectedUpdatedAt: note.updatedAt })).status, 404);
  assert.equal(row(note._id)!.markdown, short.markdown);
  // Create (Save as copy, Markdown file import) accepts the same framing.
  const created = await putNote("", { title: "Copy", markdown: short.markdown }, "POST");
  assert.equal(created.status, 201);
  // Over the note limit, or malformed, it fails clearly.
  const huge = await putNote(note._id, { markdown: "x".repeat(MAX_NOTE_BYTES + 1), expectedUpdatedAt: saved.updatedAt });
  assert.equal(huge.status, 413);
  const truncated = encodeNoteRequest({ expectedUpdatedAt: saved.updatedAt }, Buffer.from("abc"));
  const bad = await fetch(`${root}/notes/${note._id}`, {
    method: "PUT",
    headers: { "Content-Type": NOTE_REQUEST_CONTENT_TYPE },
    body: truncated.subarray(0, truncated.length - 1) as BodyInit,
  });
  assert.equal(bad.status, 400);
  const sneaky = await fetch(`${root}/notes/${note._id}`, {
    method: "PUT",
    headers: { "Content-Type": NOTE_REQUEST_CONTENT_TYPE },
    body: Buffer.concat([Buffer.from(JSON.stringify({ markdown: "x", bytes: 1 }) + "\n"), Buffer.from("y")]),
  });
  assert.equal(sneaky.status, 400);
  // JSON over 5 MB is still refused by the JSON parser.
  assert.equal((await call("/notes", "POST", { markdown: "x".repeat(5 * 1024 * 1024) })).status, 413);
});

test("a corrupted chunk is rejected at commit and nothing is published", async () => {
  const [almost] = largeNoteFixtures();
  const records = [rec(30, almost.title, almost.markdown), rec(31, "Small", "small")];
  const view = await preview(records);
  const job = await openJob(records, view);
  await upload(job.id, records, job.entries, { corrupt: [hex(30), 3] });
  const response = await commit(job.id);
  assert.equal(response.status, 422);
  const body = (await response.json()) as { code: string; noteId: string };
  assert.equal(body.code, "IMPORT_CORRUPT");
  assert.equal(body.noteId, hex(30));
  assert.equal(noteCount(), 0);
  assert.equal((getSqlite().prepare("SELECT COUNT(*) AS n FROM library_import_receipts").get() as { n: number }).n, 0);
  // The failure is final for this job.
  assert.equal((await commit(job.id)).status, 422);
  assert.equal((await call(`/library/imports/${job.id}`, "DELETE")).status, 204);
  assert.equal(stagedImportRows(), 0);
  // A batch whose text doesn't match its digest is refused when uploaded.
  const view2 = await preview([rec(32, "Tampered", "abc")]);
  const job2 = await openJob([rec(32, "Tampered", "abc")], view2);
  const tampered = { ...asImportNote(rec(32, "Tampered", "abc")), markdown: "abd" };
  assert.equal((await call(`/library/imports/${job2.id}/batches/0`, "PUT", { notes: [tampered] })).status, 422);
});

test("batches and job creation are idempotent, and conflicting repeats return 409", async () => {
  const records = [rec(40, "One", "one"), rec(41, "Two", "two")];
  const view = await preview(records);
  const job = await openJob(records, view);
  assert.equal((await call("/library/imports", "POST", job.request)).status, 201);
  assert.equal(
    (await call("/library/imports", "POST", { ...job.request, receiptSeq: job.request.receiptSeq + 1 })).status,
    409,
  );
  const batch = { notes: records.map(asImportNote) };
  assert.equal((await call(`/library/imports/${job.id}/batches/0`, "PUT", batch)).status, 200);
  assert.equal((await call(`/library/imports/${job.id}/batches/0`, "PUT", batch)).status, 200);
  assert.equal((await call(`/library/imports/${job.id}/batches/0`, "PUT", { notes: [batch.notes[0]] })).status, 409);
  // The same note under another number is already staged: an identical retry.
  assert.equal((await call(`/library/imports/${job.id}/batches/1`, "PUT", { notes: [batch.notes[0]] })).status, 200);
  const response = await commit(job.id);
  assert.equal(response.status, 200);
  // After commit, creation with the same request returns the receipt.
  const replay = (await (await call("/library/imports", "POST", job.request)).json()) as LibraryImportStatus;
  assert.equal(replay.state, "committed");
  assert.equal(replay.receipt?.counts.imported, 2);
  // Validation.
  for (const bad of [
    { ...job.request, id: "short" },
    { ...job.request, entries: [] },
    { ...job.request, entries: [{ ...job.entries[0], action: "reuse" }] },
    { ...job.request, entries: [{ ...job.entries[0], upload: null }] },
  ])
    assert.equal((await call("/library/imports", "POST", bad)).status, 400);
  const busy = [];
  for (let i = 0; i < importSettings.maxJobs; i++) busy.push(await openJob([rec(50 + i, "x", "x")], await preview([rec(50 + i, "x", "x")])));
  const third = await preview([rec(60, "x", "x")]);
  const blocked = await call("/library/imports", "POST", {
    id: randomBytes(16).toString("hex"),
    exportedAt: T0,
    receiptSeq: third.receiptSeq,
    entries: [{ ...busy[0].entries[0], id: hex(60), fingerprint: third.notes[0].fingerprint }],
  });
  assert.equal(blocked.status, 429);
});

test("cancellation mid-upload and expiry release staging and publish nothing", async () => {
  const [almost] = largeNoteFixtures();
  const records = [rec(70, almost.title, almost.markdown)];
  const view = await preview(records);
  const job = await openJob(records, view);
  const { markdown, ...header } = asImportNote(records[0]);
  assert.equal((await call(`/library/imports/${job.id}/notes/${hex(70)}`, "PUT", header)).status, 200);
  const bytes = Buffer.from(markdown, "utf8");
  assert.equal((await putChunk(job.id, hex(70), 0, bytes.subarray(0, IMPORT_CHUNK_BYTES))).status, 200);
  assert.ok(stagedImportRows() > 0);
  assert.equal((await call(`/library/imports/${job.id}`, "DELETE")).status, 204);
  assert.equal(stagedImportRows(), 0);
  assert.equal((await putChunk(job.id, hex(70), 1, bytes.subarray(IMPORT_CHUNK_BYTES, 2 * IMPORT_CHUNK_BYTES))).status, 404);
  assert.equal((await commit(job.id)).status, 404);
  assert.equal(noteCount(), 0);

  const later = await openJob(records, view);
  await upload(later.id, records, later.entries);
  const start = Date.now();
  importSettings.now = () => start + importSettings.idleMs + 1;
  assert.equal((await call(`/library/imports/${later.id}`)).status, 404);
  assert.equal(stagedImportRows(), 0);
  assert.equal(noteCount(), 0);
});

test("a restart before commit discards the upload; after commit the receipt answers", async () => {
  const records = linked();
  const view = await preview(records);
  const job = await openJob(records, view);
  await upload(job.id, records, job.entries);
  closeSqlite();
  getSqlite();
  assert.equal((await commit(job.id)).status, 404);
  assert.equal(noteCount(), 0);
  assert.equal(activeImportJobs(), 0);

  const done = await importAll(records);
  const embeddings = () =>
    (getSqlite().prepare("SELECT SUM(embedding_pending) AS n, COUNT(*) AS c FROM notes").get() as { n: number; c: number });
  const before = embeddings();
  closeSqlite();
  getSqlite();
  // The lost reply is recovered from the receipt, without another copy or
  // another embedding request.
  const replay = await commit(done.job.id);
  assert.equal(replay.status, 200);
  const receipt = (await replay.json()) as LibraryImportReceipt;
  assert.equal(receipt.replayed, true);
  assert.deepEqual(receipt.idMap, done.receipt.idMap);
  assert.deepEqual(embeddings(), before);
  const status = (await (await call(`/library/imports/${done.job.id}`)).json()) as LibraryImportStatus;
  assert.equal(status.state, "committed");
});

test("concurrent and repeated commits return one result", async () => {
  const records = [rec(80, "Once", "once"), rec(81, "Twice", "twice")];
  const view = await preview(records);
  const job = await openJob(records, view);
  await upload(job.id, records, job.entries);
  const [a, b] = await Promise.all([commit(job.id), commit(job.id)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const [ra, rb] = (await Promise.all([a.json(), b.json()])) as LibraryImportReceipt[];
  assert.deepEqual(ra.idMap, rb.idMap);
  assert.equal(noteCount(), 2);
  const again = (await (await commit(job.id)).json()) as LibraryImportReceipt;
  assert.equal(again.replayed, true);
  assert.equal(noteCount(), 2);
});

test("a failure inside the commit transaction rolls back every note and the receipt", async () => {
  const records = linked();
  const view = await preview(records);
  const job = await openJob(records, view);
  await upload(job.id, records, job.entries);
  importSettings.beforeCommit = () => {
    throw new Error("Injected");
  };
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const response = await commit(job.id);
    assert.equal(response.status, 500);
    // The first reply already explains it, like every later one.
    const first = await response.json();
    assert.deepEqual(first, {
      error: "The import couldn’t be saved, so nothing was imported. Try again. If it keeps happening, restart Inkleaf and its local server.",
      code: "IMPORT_FAILED",
    });
    assert.deepEqual(await (await commit(job.id)).json(), first);
  } finally {
    console.error = original;
  }
  assert.equal(noteCount(), 0);
  assert.equal((getSqlite().prepare("SELECT COUNT(*) AS n FROM library_import_entries").get() as { n: number }).n, 0);
  assert.equal((getSqlite().prepare("SELECT COUNT(*) AS n FROM link_index_state").get() as { n: number }).n, 0);
  assert.ok(!JSON.stringify(logged).includes("Orchard"));
});

test("import routes never log note content", async () => {
  const secret = "SECRET-IMPORT-" + Math.random();
  const logged: unknown[] = [];
  const methods = ["log", "info", "warn", "error"] as const;
  const originals = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (...args: unknown[]) => void logged.push(args);
  try {
    await importAll([rec(90, secret, secret), rec(91, "Links", `${link(secret, 90)} ${link("gone", 92)}`)]);
    await call("/library/imports/preview", "POST", { notes: [{ id: secret }] });
  } finally {
    methods.forEach((m, i) => (console[m] = originals[i]));
  }
  assert.ok(!JSON.stringify(logged).includes("SECRET-IMPORT"));
});

test("concurrent identical retries of batches, headers and chunks all succeed", async () => {
  const [almost] = largeNoteFixtures();
  const records = [rec(100, "One", "one"), rec(101, "Two", "two"), rec(102, almost.title, almost.markdown)];
  const view = await preview(records);
  const job = await openJob(records, view);
  const batch = { notes: records.slice(0, 2).map(asImportNote) };
  const batches = await Promise.all(
    Array.from({ length: 4 }, () => call(`/library/imports/${job.id}/batches/0`, "PUT", batch)),
  );
  assert.deepEqual(batches.map((r) => r.status), [200, 200, 200, 200]);
  // The same notes under another batch number are already staged: success.
  assert.equal((await call(`/library/imports/${job.id}/batches/7`, "PUT", batch)).status, 200);
  // Different contents for a staged note still conflict.
  const changed = { notes: [{ ...asImportNote(rec(100, "One", "ONE")) }] };
  assert.equal((await call(`/library/imports/${job.id}/batches/8`, "PUT", changed)).status, 422);
  const { markdown, ...header } = asImportNote(records[2]);
  const headers = await Promise.all(
    Array.from({ length: 4 }, () => call(`/library/imports/${job.id}/notes/${hex(102)}`, "PUT", header)),
  );
  assert.deepEqual(headers.map((r) => r.status), [200, 200, 200, 200]);
  const bytes = Buffer.from(markdown, "utf8");
  for (let i = 0; i < importChunkCount(bytes.length); i++) {
    const chunk = bytes.subarray(i * IMPORT_CHUNK_BYTES, (i + 1) * IMPORT_CHUNK_BYTES);
    const sent = await Promise.all([putChunk(job.id, hex(102), i, chunk), putChunk(job.id, hex(102), i, chunk)]);
    assert.deepEqual(sent.map((r) => r.status), [200, 200]);
  }
  const done = await commit(job.id);
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(noteCount(), 3);
});

test("a later import of a missing target fills its placeholder, so earlier links resolve", async () => {
  const first = await importAll([rec(110, "A", `See ${link("M", 111)}\n`)]);
  const placeholder = first.receipt.idMap[hex(111)].localId;
  const later = [rec(111, "M", "Target\n")];
  const view = await preview(later);
  assert.equal(view.notes[0].status, "new");
  assert.equal(view.notes[0].placeholder, placeholder);
  const { receipt } = await importAll(later);
  assert.equal(receipt.idMap[hex(111)].localId, placeholder);
  assert.equal(row(placeholder)!.title, "M");
  const a = first.receipt.idMap[hex(110)].localId;
  assert.equal(row(a)!.markdown, `See [M](inkleaf:note/${placeholder})\n`);
  // The placeholder is consumed: a third archive linking to M gets a new one.
  const again = await preview([rec(112, "C", `To ${link("M", 111)}`)]);
  assert.deepEqual(again.placeholders, {});
});

test("links to an omitted or skipped note stay unresolved, even with an unchanged copy here", async () => {
  // Deliberate for 1.9.0: an unchanged copy may not be the version this
  // archive meant, and the note may have been left out on purpose.
  const target = rec(115, "Target", "Unchanged\n");
  const first = await importAll([target]);
  const copy = first.receipt.idMap[hex(115)].localId;
  const cases: [string, LibraryExportRecord[]][] = [
    ["omitted", [rec(116, "Source", `To ${link("T", 115)}\n`)]],
    ["skipped", [rec(117, "Source", `To ${link("T", 115)}\n`), target]],
  ];
  for (const [name, records] of cases) {
    const { view, receipt } = await importAll(records, (r) => (r === target ? "skip" : "import"));
    if (records.includes(target)) assert.equal(view.notes[1].status, "exact", name);
    const { kind, localId } = receipt.idMap[hex(115)];
    assert.equal(kind, "placeholder", name);
    assert.notEqual(localId, copy, name);
    assert.equal(row(localId), undefined, name);
    const source = receipt.idMap[records[0].id].localId;
    assert.equal(row(source)!.markdown, `To [T](inkleaf:note/${localId})\n`, name);
  }
});

test("previousTargets reports the IDs an earlier import gave each target", async () => {
  const records = [rec(120, "A", `${link("B", 121)} ${link("gone", 129)}`), rec(121, "B", "b")];
  const first = await importAll(records);
  const view = await preview(records);
  assert.deepEqual(view.notes[0].previousTargets, {
    [hex(121)]: first.receipt.idMap[hex(121)].localId,
    [hex(129)]: first.receipt.idMap[hex(129)].localId,
  });
  assert.equal(view.placeholders[hex(129)], first.receipt.idMap[hex(129)].localId);
});

test("a note with the archive's ID arriving just before the transaction makes the commit stale", async () => {
  const records = [rec(130, "Synced later", "body")];
  await importAll(records);
  const view = await preview(records);
  assert.equal(view.notes[0].match, "receipt");
  const job = await openJob(records, view, () => "import");
  await upload(job.id, records, job.entries);
  importSettings.beforeTransaction = () => {
    // A sync pull inserts the original note between the checks and BEGIN.
    getSqlite()
      .prepare(
        "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'Synced later', 'body', '[]', 'default', 1, 2)",
      )
      .run(hex(130));
  };
  const before = noteCount() + 1;
  const response = await commit(job.id);
  assert.equal(response.status, 409);
  assert.equal(((await response.json()) as { code: string }).code, "IMPORT_STALE");
  assert.equal(noteCount(), before, "only the synced note was added");
});

test("a commit requests one sync, and the embedding pass skips imported Trash, also after replay", async () => {
  const { pushDirtyNotes, pushPendingEmbeddings } = await import("../src/services/sync.service.js");
  const { collection } = await import("./helpers/collection.js");
  let syncs = 0;
  importSettings.requestSync = () => void syncs++;
  const records = [
    rec(140, "Active", "active body"),
    rec(141, "Empty", ""),
    rec(142, "Binned", "trash body", { deletedAt: "2026-03-02T00:00:00.000Z" }),
  ];
  const { job, receipt } = await importAll(records);
  assert.equal(syncs, 1);
  const c = collection();
  await pushDirtyNotes(c);
  const embedded: string[] = [];
  const stub = async (text: string) => {
    embedded.push(text);
    return [0.1, 0.2];
  };
  await pushPendingEmbeddings(c, stub);
  assert.equal(embedded.length, 1, "only the active, non-empty note");
  assert.ok(embedded[0].includes("active body"));
  const binned = row(receipt.idMap[hex(142)].localId)!;
  assert.equal(binned.embedding_pending, 1, "kept for after a restore");
  // A replayed commit writes nothing, requests no sync and embeds nothing more.
  const replay = await commit(job.id);
  assert.equal(((await replay.json()) as LibraryImportReceipt).replayed, true);
  await pushPendingEmbeddings(c, stub);
  assert.equal(embedded.length, 1);
  assert.equal(syncs, 1);
  // A failed commit requests no sync either.
  const failing = [rec(143, "Fails", "x")];
  const view = await preview(failing);
  const failed = await openJob(failing, view);
  await upload(failed.id, failing, failed.entries);
  importSettings.beforeCommit = () => {
    throw new Error("Injected");
  };
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal((await commit(failed.id)).status, 500);
  } finally {
    console.error = original;
  }
  assert.equal(syncs, 1);
});

test("local writes refuse notes over the 8 MiB limit; sync-sized notes still export, flagged", async () => {
  const huge = "x".repeat(MAX_NOTE_BYTES + 1);
  // Create (Save as copy and Markdown import use it).
  assert.equal((await putNote("", { title: "Huge", markdown: huge }, "POST")).status, 413);
  await assert.rejects(
    notesService.createNote({ title: "Huge", markdown: huge, tags: [], notebookId: "default" }),
    notesService.NoteTooLargeError,
  );
  // A note that arrived larger through sync stays stored and exportable.
  const note = await notesService.createNote({ title: "Synced", markdown: "small", tags: [], notebookId: "default" });
  getSqlite().prepare("UPDATE notes SET markdown = ? WHERE id = ?").run(huge, note._id);
  const big = (await notesService.getNoteById(note._id))!;
  // Its title can still change; its body can't grow further.
  assert.notEqual(await notesService.updateNote(note._id, { title: "Synced big" }, big.updatedAt), "conflict");
  const titled = (await notesService.getNoteById(note._id))!;
  await assert.rejects(
    notesService.updateNote(note._id, { markdown: huge + "y" }, titled.updatedAt),
    notesService.NoteTooLargeError,
  );
  assert.equal(row(note._id)!.markdown, huge);
  // Revision restore of an oversized snapshot: copy and replace both 413.
  getSqlite().prepare("UPDATE notes SET edit_window_start = NULL WHERE id = ?").run(note._id);
  const shrunk = await notesService.updateNote(note._id, { markdown: "small again" }, titled.updatedAt);
  assert.ok(shrunk && shrunk !== "conflict");
  const [revision] = getSqlite()
    .prepare("SELECT id FROM note_revisions WHERE note_id = ? AND length(markdown) > ?")
    .all(note._id, MAX_NOTE_BYTES) as Array<{ id: string }>;
  assert.ok(revision, "the oversized version was captured");
  for (const mode of ["copy", "replace"]) {
    const response = await call(`/notes/${note._id}/revisions/${revision.id}/restore`, "POST", {
      mode,
      expectedUpdatedAt: shrunk.updatedAt,
    });
    assert.equal(response.status, 413, mode);
    assert.equal(((await response.json()) as { code: string }).code, "TOO_LARGE");
  }
  // Create and link would grow a body at the limit past it.
  // Short paragraphs, so the link check parses it rather than giving up.
  const line = "y".repeat(98) + "\n\n";
  const prefix = line.repeat(Math.floor((MAX_NOTE_BYTES - 100) / line.length));
  // Two bytes under the limit; the link replacement adds about 40.
  const edge = prefix + "z".repeat(MAX_NOTE_BYTES - 2 - prefix.length - 9) + "\n\n[[New]]";
  assert.equal(edge.length, MAX_NOTE_BYTES - 2);
  getSqlite().prepare("UPDATE notes SET markdown = ? WHERE id = ?").run(edge, note._id);
  const current = (await notesService.getNoteById(note._id))!;
  const start = edge.indexOf("[[New]]");
  const linked = await call(`/notes/${note._id}/links/create`, "POST", {
    operationId: "op-too-large-1",
    expectedUpdatedAt: current.updatedAt,
    start,
    end: start + 7,
    expected: "[[New]]",
    title: "New",
  });
  assert.equal(linked.status, 413);
  assert.equal(row(note._id)!.markdown, edge);
  // Export counts notes over the limit, which import will leave out.
  getSqlite().prepare("UPDATE notes SET markdown = ? WHERE id = ?").run(huge, note._id);
  const job = (await (await call("/library/exports", "POST", { includeTrash: false })).json()) as { id: string; overNoteLimit: number };
  assert.equal(job.overNoteLimit, 1);
  await call(`/library/exports/${job.id}`, "DELETE");
});

test("notes the link parser can't hold in memory are reported together, and the rest still import", async () => {
  importSettings.parseHeapMb = 64;
  const dense = (n: number) => `[Fine](inkleaf:note/${hex(n)})\n\n` + "Pears\n\n".repeat(60_000);
  const records = [
    rec(1, "Dense one", dense(3)),
    rec(2, "Dense two", dense(3)),
    rec(3, "Fine", `To [One](inkleaf:note/${hex(1)})\n`),
  ];
  // Skip the webview's own scan of the dense bodies.
  const notes = records.map((r) => {
    const { markdown: _markdown, ...rest } = asImportNote(r);
    return { ...rest, targets: [] };
  });
  const view = (await (await call("/library/imports/preview", "POST", { notes })).json()) as LibraryImportPreviewResponse;
  const job = await openJob(records, view);
  await upload(job.id, records, job.entries);
  const response = await commit(job.id);
  assert.equal(response.status, 422);
  const body = (await response.json()) as { code: string; notes: string[] };
  assert.equal(body.code, "IMPORT_NOTE_UNREADABLE");
  assert.deepEqual(body.notes, [hex(1), hex(2)]);
  const count = () => (getSqlite().prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n;
  assert.equal(count(), 0);

  // Without them, the link to a dense note becomes a placeholder.
  const { receipt } = await importAll([records[2]]);
  assert.equal(receipt.counts.imported, 1);
  assert.equal(receipt.idMap[hex(1)].kind, "placeholder");
  assert.equal(count(), 1);
});

test("a body over the shared density bound never reaches the parser", async () => {
  importSettings.parseTimeoutMs = 1;
  const records = [rec(1, "Dense", `[x](inkleaf:note/${hex(9)})\n\n` + "a\n\n".repeat(660_000))];
  const { markdown: _markdown, ...note } = asImportNote(records[0]);
  const view = (await (await call("/library/imports/preview", "POST", { notes: [{ ...note, targets: [] }] })).json()) as LibraryImportPreviewResponse;
  const job = await openJob(records, view);
  await upload(job.id, records, job.entries);
  const response = await commit(job.id);
  assert.equal(response.status, 422);
  assert.deepEqual(((await response.json()) as { notes: string[] }).notes, [hex(1)]);
});

// One paragraph of unclosed links keeps the parser busy for many seconds.
async function slowJob() {
  const records = [rec(1, "Slow", `[x](inkleaf:note/${hex(9)})\n\n` + "[a](".repeat(60_000))];
  const { markdown: _markdown, ...note } = asImportNote(records[0]);
  const response = await call("/library/imports/preview", "POST", { notes: [{ ...note, targets: [] }] });
  const job = await openJob(records, (await response.json()) as LibraryImportPreviewResponse);
  await upload(job.id, records, job.entries);
  return job;
}

/** Import parsers of a server process, by process ID. The link indexer runs its own. */
function parsersOf(server: number): number[] {
  return execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n")
    .filter((line) => line.includes("o.targetStart"))
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([, parent]) => parent === server)
    .map(([pid]) => pid);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return done();
}

async function busyParser(server: number): Promise<number> {
  let found: number[] = [];
  assert.ok(await until(() => (found = parsersOf(server)).length > 0, 10_000), "no parser started");
  // Time to load the parser and get stuck in the body.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.ok(alive(found[0]), "the parser finished too early for this test");
  return found[0];
}

const posix = { skip: process.platform === "win32" };

for (const signal of ["SIGKILL", "SIGTERM"] as const)
  test(`a parser stops with its server after ${signal}, even mid-parse`, posix, async () => {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address() as { port: number };
    probe.close();
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: join(import.meta.dirname, ".."),
      env: { ...process.env, NODE_ENV: "test", PORT: String(port), SQLITE_PATH: join(dir, `${signal}.db`) },
      stdio: "ignore",
    });
    const usual = root;
    let parser = 0;
    try {
      root = `http://127.0.0.1:${port}/api`;
      let up = false;
      for (let i = 0; i < 200 && !up; i++) {
        up = await call("/notes").then((r) => r.ok, () => false);
        if (!up) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(up, "the server didn't start");
      const job = await slowJob();
      commit(job.id).catch(() => {});
      parser = await busyParser(child.pid!);
      const exited = once(child, "exit");
      child.kill(signal);
      await exited;
      assert.ok(await until(() => !alive(parser), 2000), "the parser outlived its server");
    } finally {
      root = usual;
      child.kill("SIGKILL");
      if (parser && alive(parser)) process.kill(parser, "SIGKILL");
    }
  });

test("cancelling a commit stops its parser", posix, async () => {
  const job = await slowJob();
  const reply = commit(job.id);
  const parser = await busyParser(process.pid);
  await call(`/library/imports/${job.id}`, "DELETE");
  assert.ok(await until(() => !alive(parser), 1000), "the parser kept running");
  assert.equal((await reply).status, 404);
  assert.deepEqual(parsersOf(process.pid), []);
  assert.equal(noteCount(), 0);
});

test("a parser that never reports ready fails the commit without blaming a note", async () => {
  Object.assign(importSettings, { startTimeoutMs: 1 });
  const records = linked();
  const view = await preview(records);
  const job = await openJob(records, view);
  await upload(job.id, records, job.entries);
  const response = await commit(job.id);
  assert.equal(response.status, 500);
  const body = (await response.json()) as { code: string; error: string; notes?: unknown };
  assert.equal(body.code, "IMPORT_FAILED");
  assert.match(body.error, /couldn’t start its link checker/);
  assert.equal(body.notes, undefined);
  assert.equal(noteCount(), 0);
});

test("a failure after COMMIT doesn't fail the import", async (t) => {
  t.mock.method(console, "error", () => {});
  importSettings.requestSync = () => {
    throw new Error("after commit");
  };
  const { receipt, job } = await importAll(linked());
  assert.equal(receipt.state, "committed");
  assert.equal(receipt.replayed, false);
  assert.equal(noteCount(), 3);
  assert.equal(((await (await commit(job.id)).json()) as LibraryImportReceipt).replayed, true);
});

const purge = async (id: string) => {
  assert.equal((await call(`/notes/${id}`, "DELETE")).status < 300, true);
  assert.equal((await call(`/notes/${id}/permanent`, "DELETE")).status < 300, true);
  assert.equal(row(id)!.purge_pending, 1);
};
/** What sync does after Atlas confirms a purge, or when it pulls a remote one. */
const hardDelete = (id: string) => getSqlite().prepare("DELETE FROM notes WHERE id = ?").run(id);
function insertNote(r: LibraryExportRecord, updatedAt = Date.parse(r.updatedAt)) {
  getSqlite()
    .prepare(
      "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(r.id, r.title, r.markdown, JSON.stringify(r.tags), r.notebookId, Date.parse(r.createdAt), updatedAt);
}

test("previousTargets follows the stored note's own import, however often it's reused", async () => {
  const records = [rec(200, "Source", `To ${link("Target", 201)}\n`), rec(201, "Target", "t\n")];
  const first = await importAll(records);
  const source = first.receipt.idMap[hex(200)].localId;
  const target = first.receipt.idMap[hex(201)].localId;
  // Import 2 reuses Source and copies Target.
  const second = await importAll(records, (r) => (r.id === hex(200) ? "reuse" : "import"));
  const copy = second.receipt.idMap[hex(201)].localId;
  assert.notEqual(copy, target);
  // Import 3 reuses both. Source still links to the original Target.
  for (let i = 0; i < 2; i++) {
    const { view } = await importAll(records);
    assert.deepEqual(view.notes.map((n) => [n.status, n.local!.id]), [["exact", source], ["exact", copy]]);
    assert.deepEqual(view.notes[0].previousTargets, { [hex(201)]: target });
    assert.ok(String(row(source)!.markdown).includes(target));
  }
  // A Source imported as a copy reports its own links, not the first one's.
  const fourth = await importAll(records, (r) => (r.id === hex(200) ? "import" : "reuse"));
  const view = await preview(records);
  assert.equal(view.notes[0].local!.id, fourth.receipt.idMap[hex(200)].localId);
  assert.deepEqual(view.notes[0].previousTargets, { [hex(201)]: copy });
});

test("previousTargets keeps a placeholder after its note was imported or purged", async () => {
  const a = rec(205, "A", `See ${link("M", 206)}\n`);
  const m = rec(206, "M", "Target\n");
  const placeholder = (await importAll([a])).receipt.idMap[hex(206)].localId;
  await importAll([a, m]);
  let view = await preview([a, m]);
  // A's link resolves to M, so reusing both changes nothing.
  assert.deepEqual(view.notes[0].previousTargets, { [hex(206)]: placeholder });
  assert.equal(view.notes[1].local!.id, placeholder);
  await purge(placeholder);
  view = await preview([a, m]);
  assert.deepEqual(view.notes[0].previousTargets, { [hex(206)]: placeholder });
  assert.equal(view.notes[1].status, "new");
  assert.equal(view.notes[1].placeholder, null, "M can't take the deleted ID, so A is flagged");
});

for (const how of ["purged here", "deleted on another device"])
  test(`a consumed placeholder is retired for good: ${how}`, async () => {
    const a = rec(210, "A", `See ${link("M", 211)}\n`);
    const m = rec(211, "M", "Target\n");
    const first = await importAll([a]);
    const placeholder = first.receipt.idMap[hex(211)].localId;
    // A second receipt records the same placeholder.
    const again = await importAll([rec(212, "B", `Also ${link("M", 211)}\n`)]);
    assert.equal(again.receipt.idMap[hex(211)].localId, placeholder);
    assert.equal((await importAll([m])).receipt.idMap[hex(211)].localId, placeholder);
    if (how === "purged here") {
      await purge(placeholder);
      assert.equal((await preview([m])).notes[0].placeholder, null, "still queued for purge");
    }
    hardDelete(placeholder);

    const view = await preview([m]);
    assert.equal(view.notes[0].status, "new");
    assert.equal(view.notes[0].placeholder, null);
    const { receipt } = await importAll([m]);
    const fresh = receipt.idMap[hex(211)].localId;
    assert.notEqual(fresh, placeholder);
    assert.equal(row(placeholder), undefined);
    // A's link stays unresolved, and a new reference gets a new placeholder.
    assert.ok(String(row(first.receipt.idMap[hex(210)].localId)!.markdown).includes(placeholder));
    const later = [rec(213, "C", `To ${link("M", 211)}\n`)];
    assert.deepEqual((await preview(later)).placeholders, {});
    const next = (await importAll(later)).receipt.idMap[hex(211)].localId;
    assert.ok(![placeholder, fresh].includes(next));
    // That one is open, so it's shared and can still be filled once.
    assert.deepEqual((await preview(later)).placeholders, { [hex(211)]: next });
  });

test("a placeholder that arrived as a note through sync is retired when it's deleted", async () => {
  const a = rec(215, "A", `See ${link("M", 216)}\n`);
  const placeholder = (await importAll([a])).receipt.idMap[hex(216)].localId;
  insertNote({ ...rec(216, "M", "Target\n"), id: placeholder });
  hardDelete(placeholder);
  const { receipt } = await importAll([rec(216, "M", "Target\n")]);
  assert.notEqual(receipt.idMap[hex(216)].localId, placeholder);
});

test("a placeholder retired just before the transaction makes the commit stale", async () => {
  const placeholder = (await importAll([rec(217, "A", `${link("M", 218)}\n`)])).receipt.idMap[hex(218)].localId;
  const m = [rec(218, "M", "Target\n")];
  const job = await openJob(m, await preview(m));
  await upload(job.id, m, job.entries);
  importSettings.beforeTransaction = () => {
    insertNote({ ...m[0], id: placeholder });
    hardDelete(placeholder);
  };
  const response = await commit(job.id);
  assert.equal(response.status, 409);
  assert.equal(row(placeholder), undefined);
});

test("a placeholder retired after the preview makes the commit stale, so no repair is promised", async () => {
  const { receipt } = await importAll([rec(260, "A", `${link("M", 261)}\n`)]);
  const placeholder = receipt.idMap[hex(261)].localId;
  const records = [rec(261, "M", "Target\n"), rec(262, "Other", "o\n")];
  const view = await preview(records);
  assert.equal(view.notes[0].placeholder, placeholder);
  const before = noteCount();
  const attempt = async () => {
    const job = await openJob(records, view);
    await upload(job.id, records, job.entries);
    return job;
  };
  const job = await attempt();
  // Another process takes the ID, then deletes the note, before confirmation.
  insertNote({ ...records[0], id: placeholder });
  hardDelete(placeholder);
  const response = await commit(job.id);
  assert.equal(response.status, 409);
  const body = (await response.json()) as { code: string; notes: string[] };
  assert.deepEqual([body.code, body.notes], ["IMPORT_STALE", [hex(261)]]);
  assert.equal(noteCount(), before);
  // A new preview no longer offers it, and that import goes through.
  assert.equal((await preview(records)).notes[0].placeholder, null);
  const again = await importAll(records);
  assert.notEqual(again.receipt.idMap[hex(261)].localId, placeholder);
});

test("receipts written before placeholders were retired are upgraded once", async () => {
  const sources = [rec(220, "A", `${link("M", 221)} ${link("N", 222)} ${link("O", 223)}\n`)];
  const { receipt } = await importAll(sources);
  const [m, n, o] = [221, 222, 223].map((id) => receipt.idMap[hex(id)].localId);
  await importAll([rec(221, "M", "m\n")]);
  hardDelete(m);
  await importAll([rec(222, "N", "n\n")]);
  // Back to the older schema, with M purged and N still here.
  const db = getSqlite();
  db.exec("DROP TRIGGER IF EXISTS library_import_retire; DROP INDEX IF EXISTS idx_library_import_placeholders;");
  const columns = () =>
    (getSqlite().prepare("PRAGMA table_info(library_import_entries)").all() as Array<{ name: string }>).map((c) => c.name);
  if (columns().includes("retired")) db.exec("ALTER TABLE library_import_entries DROP COLUMN retired");
  closeSqlite();
  getSqlite();
  closeSqlite();
  hardDelete(n);
  const { notes } = await preview([rec(221, "M", "m\n"), rec(222, "N", "n\n"), rec(223, "O", "o\n")]);
  assert.deepEqual(notes.map((x) => x.placeholder), [null, null, o]);
});

test("an untouched copy is offered when the note with the archive's ID changed", async () => {
  const archived = rec(230, "Plan", `See ${link("Other", 231)}\n`);
  insertNote({ ...archived, markdown: "Edited original\n" }, Date.parse(archived.updatedAt) + 1);
  assert.deepEqual((await preview([archived])).notes.map((x) => [x.status, x.match]), [["divergent", "same-id"]]);
  const first = await importAll([archived]);
  const copy = first.receipt.idMap[hex(230)].localId;
  const placeholder = first.receipt.idMap[hex(231)].localId;

  const offered = async () => {
    const [x] = (await preview([archived])).notes;
    return [x.status, x.match, x.local!.id];
  };
  assert.deepEqual(await offered(), ["exact", "receipt", copy]);
  assert.deepEqual((await preview([archived])).notes[0].previousTargets, { [hex(231)]: placeholder });
  const before = noteCount();
  const reused = await importAll([archived]);
  assert.deepEqual(reused.receipt.idMap[hex(230)], { localId: copy, kind: "reused" });
  assert.equal(noteCount(), before);
  assert.equal(row(hex(230))!.markdown, "Edited original\n");

  // With several untouched copies, the newest is offered, then the older one.
  const second = (await importAll([archived], () => "import")).receipt.idMap[hex(230)].localId;
  assert.deepEqual(await offered(), ["exact", "receipt", second]);
  assert.equal((await call(`/notes/${second}`, "DELETE")).status < 300, true);
  assert.deepEqual(await offered(), ["exact", "receipt", copy], "a trashed copy no longer matches");

  // The copy changes between preview and commit.
  const view = await preview([archived]);
  const job = await openJob([archived], view);
  const saved = await notesService.getNoteById(copy);
  await notesService.updateNote(copy, { markdown: "Edited copy" }, saved!.updatedAt);
  const response = await commit(job.id);
  assert.equal(response.status, 409);
  assert.deepEqual(((await response.json()) as { notes: string[] }).notes, [hex(230)]);
  assert.deepEqual(await offered(), ["divergent", "same-id", hex(230)]);

  // Another archived version of the note never matches a copy of this one.
  const other = { ...archived, markdown: "Another version\n" };
  assert.equal((await preview([other])).notes[0].status, "divergent");
  // The original restored to the archived content wins over any copy.
  getSqlite().prepare("UPDATE notes SET markdown = ? WHERE id = ?").run(archived.markdown, hex(230));
  assert.deepEqual(await offered(), ["exact", "same-id", hex(230)]);
});

test("a changed original doesn't hide a change to it just before the transaction", async () => {
  const archived = rec(235, "Plan", "Archived\n");
  insertNote({ ...archived, markdown: "Edited\n" });
  await importAll([archived]);
  const job = await openJob([archived], await preview([archived]));
  importSettings.beforeTransaction = () => {
    getSqlite().prepare("UPDATE notes SET markdown = 'Archived\n', updated_at = updated_at + 1 WHERE id = ?").run(hex(235));
  };
  assert.equal((await commit(job.id)).status, 409);
});

test("missingTargets names the stored links of an exact match that lead to no note", async () => {
  const records = [
    rec(240, "Source", `${link("T", 241)} ${link("Gone", 242)}\n`),
    rec(241, "Target", "t\n"),
  ];
  const target = (await importAll(records)).receipt.idMap[hex(241)].localId;
  const missing = async () => (await preview(records)).notes[0].missingTargets;
  assert.deepEqual(await missing(), [hex(242)], "an unfilled placeholder");
  await call(`/notes/${target}`, "DELETE");
  assert.deepEqual(await missing(), [hex(242)], "a note in Trash is still here");
  await call(`/notes/${target}/permanent`, "DELETE");
  assert.deepEqual(await missing(), [hex(241), hex(242)], "pending purge");
  // A same-ID match keeps the archive's own IDs.
  insertNote(records[0]);
  assert.deepEqual(await missing(), [hex(241), hex(242)]);
  insertNote(records[1]);
  assert.deepEqual(await missing(), [hex(242)]);
});

test("a placeholder an older build records again after it was retired stays retired", async () => {
  const { receipt } = await importAll([rec(245, "A", `${link("M", 246)}\n`)]);
  const placeholder = receipt.idMap[hex(246)].localId;
  insertNote({ ...rec(246, "M", "m\n"), id: placeholder });
  hardDelete(placeholder);
  await importAll([rec(247, "B", "b\n")]);
  getSqlite()
    .prepare(
      `INSERT INTO library_import_entries (import_id, source_id, local_id, kind)
       SELECT import_id, ?, ?, 'placeholder' FROM library_import_receipts ORDER BY seq DESC LIMIT 1`,
    )
    .run(hex(246), placeholder);
  const view = await preview([rec(246, "M", "m\n"), rec(248, "C", link("M", 246))]);
  assert.equal(view.notes[0].placeholder, null);
  assert.deepEqual(view.placeholders, {});
});

test("the upgrade retires a placeholder that only a synced note has", async () => {
  const { receipt } = await importAll([rec(250, "A", `${link("M", 251)}\n`)]);
  const placeholder = receipt.idMap[hex(251)].localId;
  insertNote({ ...rec(251, "M", "m\n"), id: placeholder });
  getSqlite().exec(OLD_RECEIPTS);
  closeSqlite();
  getSqlite();
  hardDelete(placeholder);
  assert.equal((await preview([rec(251, "M", "m\n")])).notes[0].placeholder, null);
});

const OLD_RECEIPTS = `
  DROP TRIGGER library_import_retire;
  DROP INDEX idx_library_import_placeholders;
  ALTER TABLE library_import_entries DROP COLUMN retired;`;
for (const [what, older] of [
  ["import receipts", OLD_RECEIPTS],
  ["link index", "ALTER TABLE note_links DROP COLUMN context_text; ALTER TABLE link_index_state DROP COLUMN format_version; ALTER TABLE link_index_state DROP COLUMN too_large_versions;"],
  ["search text", null],
] as const)
  test(`two processes can upgrade the ${what} of one store at once`, async () => {
    const db = getSqlite();
    const columns = (table: string) =>
      (getSqlite().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name).sort();
    const tables = ["notes", "note_links", "link_index_state", "library_import_entries"];
    const current = tables.map(columns);
    if (older) db.exec(older);
    else {
      // The search index and its triggers read these columns.
      for (const { name } of db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%search_%'")
        .all() as Array<{ name: string }>)
        db.exec(`DROP TRIGGER ${name}`);
      db.exec("DROP TABLE IF EXISTS notes_fts");
      for (const { name } of db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'view'")
        .all() as Array<{ name: string }>)
        db.exec(`DROP VIEW ${name}`);
      db.exec("ALTER TABLE notes DROP COLUMN search_markdown; ALTER TABLE notes DROP COLUMN search_source;");
    }
    closeSqlite();
    // Another process upgrades the store right after this one looked at it.
    const exec = DatabaseSync.prototype.exec;
    let raced = false;
    DatabaseSync.prototype.exec = function (sql: string) {
      if (!raced && (sql === "BEGIN IMMEDIATE" || sql.startsWith("ALTER TABLE"))) {
        raced = true;
        const other = spawnSync(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", 'const { getSqlite, closeSqlite } = await import("./src/db/sqlite.ts"); getSqlite(); closeSqlite();'],
          { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
        );
        assert.equal(other.status, 0, other.stderr);
      }
      return exec.call(this, sql);
    };
    try {
      getSqlite();
    } finally {
      DatabaseSync.prototype.exec = exec;
    }
    assert.equal(raced, true);
    assert.deepEqual(tables.map(columns), current);
  });
