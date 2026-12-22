import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { strToU8, zipSync } from "fflate";
import { NOTE_REQUEST_CONTENT_TYPE } from "@inkleaf/library-archive";
import { largeNoteFixtures } from "@inkleaf/library-archive/fixtures";

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../backend/dist/app.js");
const { getSqlite } = await import("../../backend/dist/db/sqlite.js");
const { activeImportJobs, stagedImportRows } = await import(
  "../../backend/dist/services/library-import.service.js"
);

let browser, server, base;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function api(path, method = "GET", data) {
  const response = await fetch(base + "/api" + path, {
    method,
    body: data === undefined ? undefined : JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });
  assert.ok(response.ok, `${method} ${path} ${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function openApp(t, { timeout = 10000 } = {}) {
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.unrouteAll({ behavior: t.passed ? "wait" : "ignoreErrors" });
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(timeout);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      const response = await route.fetch({ url: base + url.pathname + url.search });
      return route.fulfill({ response });
    }
    if (url.pathname !== "/" && !url.pathname.startsWith("/assets/")) return route.abort();
    const file = url.pathname === "/" ? "/index.html" : url.pathname;
    return route.fulfill({ path: fileURLToPath(new URL("../dist" + file, import.meta.url)) });
  });
  await page.goto("http://localhost:5173/");
  await page.getByRole("button", { name: "Import library" }).waitFor();
  return page;
}

function reset() {
  getSqlite().exec("DELETE FROM notes; DELETE FROM library_import_receipts;");
}

const rows = () =>
  getSqlite().prepare("SELECT * FROM notes ORDER BY created_at, id").all();
const row = (id) => getSqlite().prepare("SELECT * FROM notes WHERE id = ?").get(id);
const link = (label, id) => `[${label}](inkleaf:note/${id})`;

async function exportArchive(page, includeTrash = false) {
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  if (includeTrash) await dialog.getByRole("checkbox").check();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dialog.getByRole("button", { name: /^Export \d+ notes?$/ }).click(),
  ]);
  const bytes = await readFile(await download.path());
  await dialog.getByRole("button", { name: "Done" }).click();
  return bytes;
}

/** Open the import dialog, choose the archive and wait for the review. */
async function chooseArchive(page, bytes, name = "library.zip") {
  await page.getByRole("button", { name: "Import library" }).click();
  const dialog = page.getByRole("dialog", { name: "Import library" });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  await chooser.setFiles({ name, mimeType: "application/zip", buffer: Buffer.from(bytes) });
  return dialog;
}

async function counts(dialog) {
  const text = await dialog.locator("[data-import-counts]").innerText();
  return Object.fromEntries(
    text
      .split("\n")
      .map((line) => line.split(": "))
      .map(([k, v]) => [k, Number(v.replace(/,/g, ""))]),
  );
}

async function linkedLibrary() {
  // A cycle with a self-link, and a trashed note linking into it.
  const a = await api("/notes", "POST", { title: "Orchard", markdown: "draft" });
  const b = await api("/notes", "POST", { title: "Pears", markdown: "draft" });
  const c = await api("/notes", "POST", { title: "Binned", markdown: `Old ${link("Pears", b._id)}\n` });
  await api(`/notes/${a._id}`, "PUT", {
    markdown: `See ${link("Pears", b._id)} and ${link("here", a._id)}.\n\`${link("code", b._id)}\`\n`,
  });
  await api(`/notes/${b._id}`, "PUT", { markdown: `Back to ${link("Orchard", a._id)}\r\n` });
  await api(`/notes/${c._id}`, "DELETE");
  return { a: (await api(`/notes/${a._id}`)), b: await api(`/notes/${b._id}`), c: row(c._id) };
}

test("linked notes restore into an empty profile, and a second import reuses them", async (t) => {
  reset();
  const original = await linkedLibrary();
  const page = await openApp(t);
  const archive = await exportArchive(page, true);
  reset();
  await page.reload();
  await page.getByRole("button", { name: "Import library" }).waitFor();

  let previewWrites = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/library/imports") && !r.url().endsWith("/preview")) previewWrites++;
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-summary]").getByText("3 notes: 2 active notes and 1 in Trash").waitFor();
  // Trash is opt-in: only active notes are offered until the box is ticked.
  const trashBox = dialog.getByRole("checkbox", { name: "Import 1 note from Trash" });
  assert.equal(await trashBox.isChecked(), false);
  await dialog.getByRole("button", { name: "Import 2 notes" }).waitFor();
  assert.equal((await counts(dialog)).New, 2);
  await trashBox.check();
  assert.deepEqual(await counts(dialog), {
    New: 3,
    "Already in this library, unchanged": 0,
    "Changed here or in the archive": 0,
    "Same title as a different note here": 0,
    "Notes with links to notes not imported": 0,
    "Can’t be imported": 0,
  });
  await dialog.locator("[data-import-disclosure]").getByText("may be billed").waitFor();
  // Preview wrote nothing and opened no job.
  assert.equal(rows().length, 0);
  assert.equal(previewWrites, 0);
  await dialog.getByRole("button", { name: "Import 3 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 3 notes (1 in Trash).").waitFor();
  await dialog.getByRole("button", { name: "Done" }).click();

  // The sidebar refreshed. IDs are fresh; links follow the map.
  await page.getByRole("button", { name: /^Orchard / }).waitFor();
  const imported = rows();
  assert.equal(imported.length, 3);
  const byTitle = Object.fromEntries(imported.map((r) => [r.title, r]));
  for (const r of imported) {
    assert.ok(![original.a._id, original.b._id, original.c.id].includes(r.id));
    assert.equal(r.dirty, 1);
    assert.equal(r.purge_pending, 0);
  }
  const { Orchard: a, Pears: b, Binned: c } = byTitle;
  assert.equal(
    a.markdown,
    `See ${link("Pears", b.id)} and ${link("here", a.id)}.\n\`${link("code", original.b._id)}\`\n`,
  );
  assert.equal(b.markdown, `Back to ${link("Orchard", a.id)}\r\n`);
  assert.equal(c.markdown, `Old ${link("Pears", b.id)}\n`);
  assert.equal(c.deleted, 1);
  assert.equal(c.deleted_at, original.c.deleted_at);
  assert.equal(a.created_at, Date.parse(original.a.createdAt));
  assert.equal(c.embedding_pending, 1, "Trash keeps its pending embedding for after restore");
  assert.equal(activeImportJobs(), 0);
  assert.equal(stagedImportRows(), 0);

  // The same archive again: every note is an unchanged repeat.
  const again = await chooseArchive(page, archive);
  await again.locator("[data-import-counts]").waitFor();
  await again.getByRole("checkbox", { name: "Import 1 note from Trash" }).check();
  assert.equal((await counts(again))["Already in this library, unchanged"], 3);
  assert.equal((await counts(again)).New, 0);
  await again.getByRole("button", { name: "Record as imported" }).click();
  await again.locator("[data-import-done]").getByText("No new notes imported · reused 3 existing notes.").waitFor();
  assert.equal(rows().length, 3);
});

test("a conflicting destination edit needs a choice, and a stale preview is refreshed", async (t) => {
  reset();
  await linkedLibrary();
  const page = await openApp(t);
  const archive = await exportArchive(page, false);
  reset();
  // First import, then a local edit to one imported note.
  let dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-done]").waitFor();
  await dialog.getByRole("button", { name: "Done" }).click();
  const pears = rows().find((r) => r.title === "Pears");
  await api(`/notes/${pears.id}`, "PUT", { markdown: "Edited here" });

  dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-divergent]").waitFor();
  assert.equal((await counts(dialog))["Changed here or in the archive"], 1);
  const confirm = dialog.locator("[data-import-confirm]");
  assert.equal(await confirm.isDisabled(), true, "a divergent note needs a choice");
  await dialog.getByText("Choose Import as copy or Skip for 1 changed note").waitFor();
  await dialog.getByLabel("Choice for Pears").selectOption("import");
  // Orchard is reused, but still links to the local Pears, not the copy.
  await dialog.locator("[data-import-reuse-warnings]").getByText("Orchard").waitFor();

  // Before confirming, the reused Orchard changes elsewhere: 409, refresh.
  const orchard = rows().find((r) => r.title === "Orchard");
  await api(`/notes/${orchard.id}`, "PUT", { title: "Orchard (renamed)" });
  await confirm.click();
  await dialog.locator("[data-import-notice]").getByText("1 note changed since the preview").waitFor();
  await dialog.getByLabel("Choice for Orchard").waitFor();
  assert.equal(rows().length, 2, "nothing imported on a stale preview");
  assert.equal(activeImportJobs(), 0);
  await dialog.getByRole("button", { name: "Import all as copies" }).click();
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 2 notes.").waitFor();
  assert.equal(rows().length, 4);
  // The copies link to each other, never to the edited originals.
  const copies = rows().filter((r) => r.title === "Orchard" || (r.title === "Pears" && r.id !== pears.id));
  const copyIds = new Set(copies.map((r) => r.id));
  for (const copy of copies)
    // Code spans keep their literal text.
    for (const [, id] of copy.markdown.replace(/`[^`]*`/g, "").matchAll(/\(inkleaf:note\/([0-9a-f]{24})\)/g))
      assert.ok(copyIds.has(id), "links stay among the copies");
});

test("an omitted trashed target becomes a placeholder, never an unrelated local note", async (t) => {
  reset();
  const target = await api("/notes", "POST", { title: "Old target", markdown: "Gone" });
  const source = await api("/notes", "POST", { title: "Source", markdown: `To ${link("Old", target._id)}\n` });
  await api(`/notes/${target._id}`, "DELETE");
  const page = await openApp(t);
  const archive = await exportArchive(page, true);
  reset();
  // An unrelated note happens to use the omitted target's ID.
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'Unrelated', 'x', '[]', 'default', 1, 1)")
    .run(target._id);
  await page.reload();
  const dialog = await chooseArchive(page, archive);
  // Trash stays out by default.
  assert.equal(await dialog.getByRole("checkbox", { name: "Import 1 note from Trash" }).isChecked(), false);
  await dialog.locator("[data-import-unresolved]").getByText("1 note links to notes that won’t be imported").waitFor();
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 1 note.").waitFor();
  await dialog.getByText("Links to 1 note not in this import stay unresolved").waitFor();
  const imported = rows().find((r) => r.title === "Source");
  const [, id] = imported.markdown.match(/inkleaf:note\/([0-9a-f]{24})/);
  assert.notEqual(id, target._id);
  assert.equal(row(id), undefined);
  assert.notEqual(imported.id, source._id);
  assert.equal(rows().length, 2);
});

async function waitFor(check, timeout = 60000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function zip(files) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v])));
}

test("a rejected file shows specific problems and imports nothing", async (t) => {
  reset();
  const page = await openApp(t);
  let jobs = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/library/imports")) jobs++;
  });
  const body = "Hello\n";
  const note = {
    id: "a".repeat(24),
    path: `notes/Hello--${"a".repeat(24)}.md`,
    bytes: body.length,
    sha256: createHash("sha256").update("Tampered").digest("hex"),
    title: "Hello",
    tags: [],
    notebookId: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  const manifest = JSON.stringify({
    format: "inkleaf-library",
    version: 1,
    exportedAt: "2026-01-01T00:00:00.000Z",
    includesTrash: false,
    notes: [note],
  });
  let dialog = await chooseArchive(page, zip({ "manifest.json": manifest, [note.path]: body, "../evil.md": "x" }));
  await dialog.getByRole("alert").getByText("isn’t an Inkleaf library archive").waitFor();
  await dialog.locator("[data-import-issues]").getByText("../evil.md").waitFor();
  await dialog.getByRole("button", { name: "Close" }).click();

  dialog = await chooseArchive(page, zip({ "manifest.json": manifest, [note.path]: body }));
  await dialog.locator("[data-import-issues]").getByText(/SHA-256/).waitFor();
  await dialog.getByRole("button", { name: "Close" }).click();

  dialog = await chooseArchive(page, strToU8("not a zip"), "notes.zip");
  await dialog.getByRole("alert").waitFor();
  assert.equal(rows().length, 0);
  assert.equal(jobs, 0);
});

test("cancelling mid-upload deletes the job and imports nothing", async (t) => {
  reset();
  for (let i = 0; i < 3; i++) await api("/notes", "POST", { title: `Note ${i}`, markdown: `Body ${i}` });
  const page = await openApp(t);
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  const held = Promise.withResolvers();
  const uploading = Promise.withResolvers();
  await page.route("**/api/library/imports/*/batches/*", async (route) => {
    uploading.resolve();
    await held.promise;
    await route.abort().catch(() => {});
  });
  const deleted = page.waitForRequest((r) => r.method() === "DELETE" && r.url().includes("/api/library/imports/"));
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 3 notes" }).click();
  await uploading.promise;
  await dialog.getByRole("button", { name: "Cancel import" }).click();
  held.resolve();
  await deleted;
  await dialog.getByRole("status").getByText("Import cancelled. Nothing was imported.").waitFor();
  await page.waitForTimeout(200);
  assert.equal(rows().length, 0);
  assert.equal(activeImportJobs(), 0);
  assert.equal(stagedImportRows(), 0);
});

test("a lost commit acknowledgement is recovered from the receipt without copies", async (t) => {
  reset();
  await linkedLibrary();
  const page = await openApp(t);
  const archive = await exportArchive(page, true);
  reset();
  await page.reload();
  const commits = [];
  await page.route("**/api/library/imports/*/commit", async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: base + url.pathname });
    commits.push(response.status());
    // The server committed, then the connection dropped before the reply.
    if (commits.length === 1) return route.abort("connectionreset");
    return route.fulfill({ response });
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("checkbox", { name: "Import 1 note from Trash" }).check();
  await dialog.getByRole("button", { name: "Import 3 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 3 notes (1 in Trash).").waitFor();
  assert.deepEqual(commits, [200, 200]);
  assert.equal(rows().length, 3);
  const pending = rows().reduce((sum, r) => sum + r.embedding_pending, 0);
  assert.equal(pending, 3, "one embedding request per note, none repeated");
  assert.equal(
    getSqlite().prepare("SELECT COUNT(*) AS n FROM library_import_receipts").get().n,
    1,
  );
});

test("the reference large notes export, import in chunks, and save after an edit", async (t) => {
  reset();
  const large = largeNoteFixtures();
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, '[]', 'default', ?, ?)",
  );
  large.forEach((f, i) => insert.run(String(i + 1).repeat(24), f.title, f.markdown, 1_000 + i, 2_000 + i));
  const page = await openApp(t, { timeout: 60000 });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  await page.getByRole("button", { name: "Import library" }).waitFor();

  // The first attempt of one chunk is lost after the server stored it; a
  // second chunk's first attempt never arrives. Both are retried.
  const attempts = new Map();
  await page.route("**/api/library/imports/*/notes/*/chunks/*", async (route) => {
    const url = new URL(route.request().url());
    const key = url.pathname.split("/").slice(-3).join("/");
    const n = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, n);
    if (key.endsWith("chunks/1") && n === 1) return route.abort("connectionreset");
    const response = await route.fetch({ url: base + url.pathname });
    if (key.endsWith("chunks/2") && n === 1) return route.abort("connectionreset");
    return route.fulfill({ response });
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 2 notes.").waitFor();
  await dialog.getByRole("button", { name: "Done" }).click();
  // Each body arrived in 1 MiB chunks: five per note, with retries.
  const notes = [...new Set([...attempts.keys()].map((k) => k.split("/")[0]))];
  assert.equal(notes.length, 2);
  for (const id of notes) {
    assert.equal(attempts.get(`${id}/chunks/1`), 2);
    assert.equal(attempts.get(`${id}/chunks/2`), 2);
    assert.equal(attempts.get(`${id}/chunks/4`), 1);
  }
  for (const f of large) {
    const r = rows().find((x) => x.title === f.title);
    assert.equal(Buffer.byteLength(r.markdown), f.markdownBytes, f.name);
    assert.equal(r.markdown, f.markdown, f.name);
  }

  // Edit and save each one through the editor.
  const types = [];
  page.on("request", (r) => {
    if (r.method() === "PUT" && /\/api\/notes\/[0-9a-f]{24}$/.test(r.url()))
      types.push(r.headers()["content-type"]);
  });
  for (const f of large) {
    const before = rows().find((x) => x.title === f.title);
    await page.locator("[data-note-row]").filter({ hasText: f.title }).click();
    const editor = page.locator(".cm-content");
    await editor.focus();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.insertText("!");
    await waitFor(() => row(before.id).markdown === f.markdown + "!");
    const saved = row(before.id);
    assert.ok(saved.updated_at > before.updated_at);
    assert.equal(saved.dirty, 1);
    await page.getByText("Saved locally", { exact: true }).waitFor();
  }
  // "Almost full" fits a JSON save; "Short paragraphs" needs the framed one.
  assert.ok(types.includes("application/json"));
  assert.ok(types.includes(NOTE_REQUEST_CONTENT_TYPE));
});

test("a corrupted chunk is rejected and nothing is published", async (t) => {
  reset();
  const [almost] = largeNoteFixtures();
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, '[]', 'default', 1, 2)")
    .run("9".repeat(24), almost.title, almost.markdown);
  await api("/notes", "POST", { title: "Small", markdown: "small" });
  const page = await openApp(t, { timeout: 60000 });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  await page.route("**/api/library/imports/*/notes/*/chunks/3", async (route) => {
    const url = new URL(route.request().url());
    const data = Buffer.from(route.request().postDataBuffer());
    data[100] ^= 1;
    const response = await route.fetch({ url: base + url.pathname, postData: data });
    return route.fulfill({ response });
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.getByRole("alert").getByText("arrived damaged").waitFor();
  assert.equal(rows().length, 0);
  assert.equal(activeImportJobs(), 0);
  assert.equal(stagedImportRows(), 0);
});

test("a reused note is flagged when its target maps elsewhere, and new notes fill earlier placeholders", async (t) => {
  reset();
  const b = await api("/notes", "POST", { title: "Target", markdown: "b" });
  await api("/notes", "POST", { title: "Source", markdown: `To ${link("T", b._id)}\n` });
  const page = await openApp(t);
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  let dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-done]").waitFor();
  await dialog.getByRole("button", { name: "Done" }).click();

  // Reimport, skipping the target: Source is reused but its link keeps the
  // earlier mapping, which this import would replace with a placeholder.
  dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-exact]").locator("summary").click();
  assert.equal(await dialog.locator("[data-import-reuse-warnings]").count(), 0);
  await dialog.getByLabel("Choice for Target").selectOption("skip");
  await dialog.locator("[data-import-reuse-warnings]").getByText("Source").waitFor();
  await dialog.getByLabel("Choice for Target").selectOption("reuse");
  await dialog.locator("[data-import-reuse-warnings]").waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // An archive with only Source leaves a placeholder; a later archive with
  // Target fills it, so Source's link resolves.
  reset();
  const onlySource = await api("/notes", "POST", { title: "Lonely", markdown: `To ${link("T", b._id)}\n` });
  await page.reload();
  const sourceArchive = await exportArchive(page);
  await api(`/notes/${onlySource._id}`, "DELETE");
  await api(`/notes/${onlySource._id}/permanent`, "DELETE");
  reset();
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'Target', 'b', '[]', 'default', 1, 2)")
    .run(b._id);
  await page.reload();
  const targetArchive = await exportArchive(page);
  reset();
  await page.reload();
  dialog = await chooseArchive(page, sourceArchive);
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.locator("[data-import-done]").waitFor();
  await dialog.getByRole("button", { name: "Done" }).click();
  const [, placeholder] = rows()[0].markdown.match(/inkleaf:note\/([0-9a-f]{24})/);
  dialog = await chooseArchive(page, targetArchive);
  await dialog.locator("[data-import-fills]").getByText("1 new note will complete links").waitFor();
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.locator("[data-import-done]").waitFor();
  assert.equal(row(placeholder).title, "Target");
});

test("uploads the server never stored are sent again after IMPORT_INCOMPLETE", async (t) => {
  reset();
  const [almost] = largeNoteFixtures();
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, '[]', 'default', 1, 2)")
    .run("8".repeat(24), almost.title, almost.markdown);
  await api("/notes", "POST", { title: "Small", markdown: "small" });
  const page = await openApp(t, { timeout: 60000 });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  // The first batch and one chunk are acknowledged but never reach Express.
  const dropped = new Set();
  await page.route("**/api/library/imports/*/batches/*", async (route) => {
    if (!dropped.has("batch")) {
      dropped.add("batch");
      return route.fulfill({ status: 200, json: { staged: 1 } });
    }
    return route.fallback();
  });
  await page.route("**/api/library/imports/*/notes/*/chunks/2", async (route) => {
    if (!dropped.has("chunk")) {
      dropped.add("chunk");
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    return route.fallback();
  });
  const commits = [];
  page.on("response", (r) => {
    if (r.url().endsWith("/commit")) commits.push(r.status());
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 2 notes.").waitFor();
  assert.deepEqual(commits, [409, 200]);
  assert.equal(rows().find((r) => r.title === almost.title).markdown, almost.markdown);
  assert.equal(rows().length, 2);
});
