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
const { activeImportJobs, importSettings, stagedImportRows } = await import(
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

async function openApp(t, { timeout = 10000, init } = {}) {
  const page = await browser.newPage({ acceptDownloads: true });
  if (init) await page.addInitScript(init);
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
    dialog.getByRole("button", { name: /^Export [\d,]+ notes?$/ }).click(),
  ]);
  const bytes = await readFile(await download.path());
  await dialog.getByRole("button", { name: "Done" }).click();
  return bytes;
}

/** Open the import dialog, choose the archive and wait for the review. */
async function chooseArchive(page, bytes, name = "library.zip") {
  // Not by role: that takes 20 seconds beside a sidebar of 10,000 notes.
  await page.locator('button[aria-label="Import library"]').click();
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

  // Reimport with a copy of the target: Source is reused, and its link still
  // leads to the first Target. Skipping Target makes no other copy.
  dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-exact]").locator("summary").click();
  assert.equal(await dialog.locator("[data-import-reuse-warnings]").count(), 0);
  await dialog.getByLabel("Choice for Target").selectOption("import");
  await dialog.locator("[data-import-reuse-warnings]").getByText("Source").waitFor();
  await dialog.getByLabel("Choice for Target").selectOption("skip");
  await dialog.locator("[data-import-reuse-warnings]").waitFor({ state: "detached" });
  await dialog.getByLabel("Choice for Target").selectOption("import");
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
  await dialog.locator("[data-import-fills]").getByText("An earlier import kept an ID for 1 of these new notes. Any link that still uses it will work").waitFor();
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

/** Choose an archive from a dialog that is already open. */
async function chooseAnother(page, dialog, bytes) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  await chooser.setFiles({ name: "other.zip", mimeType: "application/zip", buffer: Buffer.from(bytes) });
}

test("a different archive after a failed import starts from a clean review", async (t) => {
  reset();
  const first = await api("/notes", "POST", { title: "First", markdown: "one" });
  const binned = await api("/notes", "POST", { title: "Binned one", markdown: "x" });
  await api(`/notes/${binned._id}`, "DELETE");
  const page = await openApp(t);
  const firstArchive = await exportArchive(page, true);
  reset();
  await api("/notes", "POST", { title: "Second", markdown: "two" });
  await api("/notes", "POST", { title: "Third", markdown: "three" });
  const other = await api("/notes", "POST", { title: "Binned two", markdown: "y" });
  await api(`/notes/${other._id}`, "DELETE");
  await page.reload();
  const secondArchive = await exportArchive(page, true);
  reset();
  // The first archive's note changed here, so its review needs a choice.
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'First', 'edited', '[]', 'default', 1, 2)")
    .run(first._id);
  await page.reload();

  let failing = true;
  await page.route("**/api/library/imports/*/batches/*", (route) =>
    failing ? route.fulfill({ status: 500, json: { error: "Internal server error" } }) : route.fallback(),
  );
  const dialog = await chooseArchive(page, firstArchive);
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Import all as copies" }).click();
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.getByRole("alert").getByText("The local server hit a problem, so nothing was imported. Try again.").waitFor();
  failing = false;

  // Even the same archive starts over: no earlier choice or Trash tick.
  await dialog.getByRole("button", { name: "Try again" }).click();
  await chooseAnother(page, dialog, firstArchive);
  await dialog.getByText("Choose Import as copy or Skip for 1 changed note").waitFor();
  assert.equal(await dialog.getByRole("checkbox").isChecked(), false);
  await dialog.getByRole("button", { name: "Import all as copies" }).click();
  failing = true;
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.getByRole("alert").getByText("The local server hit a problem, so nothing was imported. Try again.").waitFor();
  failing = false;

  // An unreadable archive in between leaves nothing behind either.
  await dialog.getByRole("button", { name: "Try again" }).click();
  await chooseAnother(page, dialog, strToU8("not a zip"));
  await dialog.getByRole("alert").getByText("isn’t an Inkleaf library archive").waitFor();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await chooseAnother(page, dialog, secondArchive);
  await dialog.locator("[data-import-summary]").getByText("other.zip holds 3 notes").waitFor();
  assert.equal(await dialog.getByRole("checkbox").isChecked(), false, "Trash is opt-in per archive");
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 2 notes.").waitFor();
  assert.deepEqual(rows().map((r) => r.title).sort(), ["First", "Second", "Third"]);
});

test("a different archive after a failed stale refresh starts from a clean review", async (t) => {
  reset();
  await api("/notes", "POST", { title: "First", markdown: "one" });
  const page = await openApp(t);
  const firstArchive = await exportArchive(page);
  reset();
  await api("/notes", "POST", { title: "Second", markdown: "two" });
  await page.reload();
  const secondArchive = await exportArchive(page);
  reset();
  await page.reload();
  let previews = 0;
  await page.route("**/api/library/imports/preview", (route) =>
    ++previews === 2 ? route.fulfill({ status: 500, json: { error: "Internal server error" } }) : route.fallback(),
  );
  await page.route("**/api/library/imports/*/commit", (route) =>
    route.fulfill({ status: 409, json: { error: "Stale", code: "IMPORT_STALE", notes: [] } }),
  );
  const dialog = await chooseArchive(page, firstArchive);
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.getByRole("alert").getByText("The local server hit a problem, so nothing was imported. Try again.").waitFor();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await chooseAnother(page, dialog, secondArchive);
  await dialog.locator("[data-import-summary]").getByText("other.zip holds 1 note").waitFor();
  assert.equal((await counts(dialog)).New, 1);
  assert.equal(rows().length, 0);
});

test("a byte order mark and CRLF survive export and import, in batches and in chunks", async (t) => {
  reset();
  const target = "1".repeat(24);
  const fixtures = [
    { id: target, title: "Plain", markdown: "Plain\r\n" },
    { id: "2".repeat(24), title: "Small BOM", markdown: "\ufeff# Small\r\n\r\nBody\r\n" },
    { id: "3".repeat(24), title: "Two BOMs", markdown: "\ufeff\ufeffTwice\r\n" },
    { id: "4".repeat(24), title: "Linked BOM", markdown: `\ufeffTo ${link("Plain", target)}\r\n` },
    // Over the JSON limit, with characters that straddle chunk boundaries.
    { id: "5".repeat(24), title: "Large BOM", markdown: "\ufeff" + "果樹園 orchard\r\n\r\n".repeat(260_000) },
    { id: "6".repeat(24), title: "Large linked BOM", markdown: `\ufeff${link("Plain", target)}\r\n\r\n` + `${"Pears and quinces. ".repeat(100)}\r\n\r\n`.repeat(2_900) },
  ];
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, '[]', 'default', ?, ?)",
  );
  fixtures.forEach((f, i) => insert.run(f.id, f.title, f.markdown, 1_000 + i, 2_000 + i));
  const page = await openApp(t, { timeout: 60000 });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  const chunked = new Set();
  let batches = 0;
  page.on("request", (r) => {
    const chunk = r.url().match(/\/notes\/([0-9a-f]{24})\/chunks\//);
    if (chunk) chunked.add(chunk[1]);
    if (r.url().includes("/batches/")) batches++;
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 6 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 6 notes.").waitFor();
  assert.deepEqual([...chunked].sort(), [fixtures[4].id, fixtures[5].id]);
  assert.ok(batches > 0);
  const plain = rows().find((r) => r.title === "Plain").id;
  for (const f of fixtures) {
    const saved = rows().find((r) => r.title === f.title).markdown;
    // Compare without printing megabytes on failure.
    assert.ok(saved === f.markdown.replaceAll(target, plain), `${f.title} kept its exact text`);
  }
});

// Replaces workers with ones that answer a link scan only when released.
const holdWorkers = () => {
  window.__held = [];
  window.Worker = class {
    postMessage({ id }) {
      window.__held.push(() => {
        this.onmessage?.({ data: { id, started: true } });
        this.onmessage?.({ data: { id, result: { tokens: [] } } });
      });
    }
    addEventListener() {}
    terminate() {}
  };
};

test("cancelling during the final link scan returns to the start", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Linked", markdown: `To ${link("T", "a".repeat(24))}\n` });
  const page = await openApp(t, { init: holdWorkers });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  let previews = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/imports/preview")) previews++;
  });
  const dialog = await chooseArchive(page, archive);
  const held = (n) => page.waitForFunction((count) => window.__held.length === count, n);
  const release = (i) => page.evaluate((index) => window.__held[index](), i);
  const cancelled = dialog.getByRole("status").getByText("Import cancelled. Nothing was imported.");
  await held(1);
  await dialog.getByText("Checking 1 of 1 note…").waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  // The dialog answers at once, without waiting for the scan.
  await cancelled.waitFor();
  await dialog.getByRole("button", { name: "Choose archive…" }).waitFor();
  // The late reply changes nothing.
  await release(0);
  await page.waitForTimeout(200);
  await cancelled.waitFor();
  assert.equal(previews, 0);

  // Escape works the same way, and then closes the dialog.
  await chooseAnother(page, dialog, archive);
  await held(2);
  await page.keyboard.press("Escape");
  await cancelled.waitFor();
  await release(1);
  // The next import isn't affected by the abandoned scans.
  await chooseAnother(page, dialog, archive);
  await held(3);
  await release(2);
  await dialog.getByRole("button", { name: "Import 1 note" }).waitFor();
  assert.equal(rows().length, 0);
});

// Holds the read of every picked file until the test releases it by name.
const holdFiles = () => {
  const read = File.prototype.arrayBuffer;
  window.__files = {};
  File.prototype.arrayBuffer = function () {
    return new Promise((resolve) => {
      window.__files[this.name] = () => resolve(read.call(this));
    });
  };
};

/** Click Choose archive… and return the native chooser without answering it. */
async function openChooser(page, dialog) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  return chooser;
}

const asFile = (name, bytes) => ({ name, mimeType: "application/zip", buffer: Buffer.from(bytes) });

/** Two archives: "Slow" with one note and "Quick" with two. */
async function twoArchives(page) {
  reset();
  await api("/notes", "POST", { title: "Slow", markdown: "a" });
  const slow = await exportArchive(page);
  reset();
  await api("/notes", "POST", { title: "Quick 1", markdown: "b" });
  await api("/notes", "POST", { title: "Quick 2", markdown: "c" });
  await page.reload();
  const quick = await exportArchive(page);
  reset();
  await page.reload();
  return { slow, quick };
}

test("an archive that is still opening can be cancelled, and never replaces a later one", async (t) => {
  const page = await openApp(t, { init: holdFiles });
  const { slow, quick } = await twoArchives(page);
  const release = (name) => page.evaluate((n) => window.__files[n](), name);
  const opened = (name) => page.waitForFunction((n) => !!window.__files[n], name);
  await page.getByRole("button", { name: "Import library" }).click();
  const dialog = page.getByRole("dialog", { name: "Import library" });
  const cancelled = dialog.getByRole("status").getByText("Import cancelled. Nothing was imported.");

  await (await openChooser(page, dialog)).setFiles(asFile("slow.zip", slow));
  await opened("slow.zip");
  // No second archive can be chosen while one is opening.
  assert.equal(await dialog.getByRole("button", { name: "Choose archive…" }).count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await cancelled.waitFor();

  await (await openChooser(page, dialog)).setFiles(asFile("quick.zip", quick));
  await opened("quick.zip");
  await release("quick.zip");
  const summary = dialog.locator("[data-import-summary]");
  await summary.getByText("quick.zip holds 2 notes").waitFor();
  await release("slow.zip");
  await page.waitForTimeout(300);
  assert.match(await summary.innerText(), /^quick\.zip holds 2 notes/);
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 2 notes.").waitFor();
  assert.deepEqual(rows().map((r) => r.title).sort(), ["Quick 1", "Quick 2"]);
});

test("an abandoned archive landing during the commit doesn't disturb the import", async (t) => {
  const page = await openApp(t, { init: holdFiles });
  const { slow, quick } = await twoArchives(page);
  const committing = Promise.withResolvers();
  const held = Promise.withResolvers();
  await page.route("**/api/library/imports/*/commit", async (route) => {
    committing.resolve();
    await held.promise;
    await route.fallback();
  });
  await page.getByRole("button", { name: "Import library" }).click();
  const dialog = page.getByRole("dialog", { name: "Import library" });
  await (await openChooser(page, dialog)).setFiles(asFile("slow.zip", slow));
  await page.waitForFunction(() => !!window.__files["slow.zip"]);
  await page.keyboard.press("Escape");
  await dialog.getByRole("status").getByText("Import cancelled").waitFor();
  await (await openChooser(page, dialog)).setFiles(asFile("quick.zip", quick));
  await page.waitForFunction(() => !!window.__files["quick.zip"]);
  await page.evaluate(() => window.__files["quick.zip"]());
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await committing.promise;
  await page.evaluate(() => window.__files["slow.zip"]());
  await page.waitForTimeout(300);
  await dialog.getByRole("status").getByText("Saving the imported notes…").waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Cancel import" }).isDisabled(), true);
  held.resolve();
  await dialog.locator("[data-import-done]").getByText("Imported 2 notes.").waitFor();
  assert.equal(rows().length, 2);
});

test("with two pickers open, only the latest is read and it stays cancellable", async (t) => {
  const page = await openApp(t, { init: holdFiles });
  const { slow, quick } = await twoArchives(page);
  await page.getByRole("button", { name: "Import library" }).click();
  const dialog = page.getByRole("dialog", { name: "Import library" });
  const cancelled = dialog.getByRole("status").getByText("Import cancelled. Nothing was imported.");
  const first = await openChooser(page, dialog);
  // Cancel works while the picker itself is open.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await cancelled.waitFor();
  const second = await openChooser(page, dialog);
  await first.setFiles(asFile("slow.zip", slow));
  await second.setFiles(asFile("quick.zip", quick));
  await page.waitForFunction(() => !!window.__files["quick.zip"]);
  await page.evaluate(() => window.__files["slow.zip"]?.());
  await page.waitForTimeout(300);
  assert.equal(await dialog.locator("[data-import-summary]").count(), 0);
  await page.keyboard.press("Escape");
  await cancelled.waitFor();
  await page.evaluate(() => window.__files["quick.zip"]());
  await page.waitForTimeout(300);
  await cancelled.waitFor();
  await dialog.getByRole("button", { name: "Choose archive…" }).waitFor();
});

test("dismissing the picker returns to the start", async (t) => {
  const page = await openApp(t, {
    init: () => {
      HTMLInputElement.prototype.click = function () {
        window.__picker = this;
      };
    },
  });
  await page.getByRole("button", { name: "Import library" }).click();
  const dialog = page.getByRole("dialog", { name: "Import library" });
  await dialog.getByRole("button", { name: "Choose archive…" }).click();
  await page.waitForFunction(() => !!window.__picker);
  assert.equal(await dialog.getByRole("button", { name: "Choose archive…" }).count(), 0);
  await page.evaluate(() => window.__picker.dispatchEvent(new Event("cancel")));
  await dialog.getByRole("button", { name: "Choose archive…" }).waitFor();
  assert.equal(await dialog.locator("[data-import-notice]").count(), 0);
});

test("a note the commit can't check moves to the rejected list, and the rest import", async (t) => {
  const heap = importSettings.parseHeapMb;
  t.after(() => (importSettings.parseHeapMb = heap));
  importSettings.parseHeapMb = 64;
  reset();
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, '[]', 'default', ?, ?)",
  );
  const dense = `${link("Fine", "3".repeat(24))}\n\n` + "Pears\n\n".repeat(60_000);
  insert.run("1".repeat(24), "Dense one", dense, 1, 1);
  insert.run("2".repeat(24), "Dense two", dense, 2, 2);
  insert.run("3".repeat(24), "Fine", `To ${link("One", "1".repeat(24))}\n`, 3, 3);
  const page = await openApp(t, { timeout: 60000 });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  const commits = [];
  page.on("response", (r) => {
    if (r.url().endsWith("/commit")) commits.push(r.status());
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 3 notes" }).click();
  await dialog.locator("[data-import-notice]").getByText("2 notes couldn’t be imported").waitFor();
  const rejected = dialog.locator("[data-import-rejected]").getByRole("listitem");
  assert.deepEqual(await rejected.allInnerTexts(), [
    "Dense one has links, but its text is too complex to check them",
    "Dense two has links, but its text is too complex to check them",
  ]);
  // The link to a dense note is now reported, and nothing was written.
  assert.equal((await counts(dialog))["Notes with links to notes not imported"], 1);
  assert.equal(rows().length, 0);
  assert.equal(activeImportJobs(), 0);
  assert.deepEqual(commits, [422]);
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 1 note.").waitFor();
  assert.deepEqual(rows().map((r) => r.title), ["Fine"]);
  assert.ok(!rows()[0].markdown.includes("1".repeat(24)), "the link became a placeholder");
});

test("a note over the density bound is rejected during the preview", async (t) => {
  reset();
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'Dense', ?, '[]', 'default', 1, 1)")
    .run("1".repeat(24), `${link("X", "2".repeat(24))}\n\n` + "a\n\n".repeat(660_000));
  await api("/notes", "POST", { title: "Fine", markdown: "fine" });
  const page = await openApp(t, { timeout: 60000 });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  const dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-rejected]").getByText("Dense has links, but its text is too complex").waitFor();
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 1 note.").waitFor();
});

test("reading many small notes yields by time, not after every note", async (t) => {
  reset();
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, 'tiny', '[]', 'default', ?, 2)",
  );
  for (let i = 1; i <= 900; i++) insert.run(i.toString(16).padStart(24, "0"), `Note ${i}`, i);
  const page = await openApp(t);
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  // Browsers clamp nested timers to 4 ms, so one per note adds up.
  await page.evaluate(() => {
    // Every reading of the clock takes 1 ms, so the work has a known length.
    const now = performance.now.bind(performance);
    let calls = 0;
    performance.now = () => now() + calls++;
    const original = window.setTimeout;
    window.__timers = 0;
    window.setTimeout = (fn, ms, ...args) => {
      if (!ms) window.__timers++;
      return original(fn, ms, ...args);
    };
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-counts]").waitFor();
  const timers = await page.evaluate(() => window.__timers);
  assert.ok(timers >= 20, `${timers} timers: the page must still paint and handle Cancel`);
  assert.ok(timers < 450, `${timers} timers for 900 notes`);
});

test("an import that can't be confirmed still refreshes the sidebar", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Landed", markdown: "here" });
  const page = await openApp(t, { timeout: 15000 });
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  await page.route("**/api/library/imports/*", (route) =>
    route.request().method() === "GET" ? route.abort("connectionreset") : route.fallback(),
  );
  await page.route("**/api/library/imports/*/commit", async (route) => {
    await route.fetch({ url: base + new URL(route.request().url()).pathname });
    await route.abort("connectionreset");
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.getByRole("alert").getByText("couldn’t confirm the import").waitFor();
  assert.equal(rows().length, 1);
  await page.locator("[data-note-row]").filter({ hasText: "Landed" }).waitFor();
});

for (const [what, reply] of [
  ["a bare 500", { status: 500, json: { error: "Internal server error" } }],
  ["a cut-off reply", { status: 200, contentType: "application/json", body: '{"id":"ab' }],
]) {
  test(`${what} to a commit that landed still shows the receipt`, async (t) => {
    reset();
    await api("/notes", "POST", { title: "Landed", markdown: "here" });
    const page = await openApp(t, { timeout: 15000 });
    const archive = await exportArchive(page);
    reset();
    await page.reload();
    await page.route("**/api/library/imports/*/commit", async (route) => {
      await route.fetch({ url: base + new URL(route.request().url()).pathname });
      await route.fulfill(reply);
    });
    const dialog = await chooseArchive(page, archive);
    await dialog.getByRole("button", { name: "Import 1 note" }).click();
    await dialog.getByText("Imported 1 note").waitFor();
    assert.equal(rows().length, 1);
    await page.locator("[data-note-row]").filter({ hasText: "Landed" }).waitFor();
  });

  test(`${what} to a commit that never ran says nothing was imported`, async (t) => {
    reset();
    await api("/notes", "POST", { title: "Lost", markdown: "here" });
    const page = await openApp(t, { timeout: 15000 });
    const archive = await exportArchive(page);
    reset();
    await page.reload();
    let checks = 0;
    await page.route("**/api/library/imports/*", (route) => {
      if (route.request().method() === "GET") checks++;
      return route.fallback();
    });
    await page.route("**/api/library/imports/*/commit", (route) => route.fulfill(reply));
    const dialog = await chooseArchive(page, archive);
    await dialog.getByRole("button", { name: "Import 1 note" }).click();
    const alert = dialog.getByRole("alert");
    await alert.getByText("nothing was imported").waitFor();
    assert.doesNotMatch(await alert.innerText(), /JSON|Internal/);
    assert.equal(checks, 1, "the claim must be checked first");
    assert.equal(rows().length, 0);
  });
}

test("cancelling between upload retries doesn't wait for the next one", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Note", markdown: "body" });
  const page = await openApp(t);
  const archive = await exportArchive(page);
  reset();
  await page.reload();
  const fourth = Promise.withResolvers();
  let attempts = 0;
  await page.route("**/api/library/imports/*/batches/*", async (route) => {
    await route.abort("connectionreset");
    if (++attempts === 4) fourth.resolve();
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await fourth.promise;
  await page.waitForTimeout(100);
  // The next retry is about two seconds away.
  await dialog.getByRole("button", { name: "Cancel import" }).click();
  await dialog.getByRole("status").getByText("Import cancelled").waitFor({ timeout: 1000 });
  assert.equal(attempts, 4);
});

test("comparing with the library has a Cancel button", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Note", markdown: "body" });
  const page = await openApp(t);
  const archive = await exportArchive(page);
  const held = Promise.withResolvers();
  await page.route("**/api/library/imports/preview", async (route) => {
    await held.promise;
    await route.abort().catch(() => {});
  });
  const dialog = await chooseArchive(page, archive);
  await dialog.getByRole("status").getByText("Comparing with this library…").waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByRole("status").getByText("Import cancelled").waitFor();
  held.resolve();
});

const hex = (n) => n.toString(16).padStart(24, "0");
function insertNotes(notes) {
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at) VALUES (?, ?, ?, '[]', 'default', ?, 2, ?, ?)",
  );
  getSqlite().exec("BEGIN");
  for (const [n, title, markdown = title, trashed = false] of notes)
    insert.run(hex(n), title, markdown, n, trashed ? 1 : 0, trashed ? 2 : null);
  getSqlite().exec("COMMIT");
}
/** Export the notes, then leave an empty library behind. */
async function archiveOf(page, notes, includeTrash = false) {
  reset();
  insertNotes(notes);
  await page.reload();
  const archive = await exportArchive(page, includeTrash);
  reset();
  await page.reload();
  return archive;
}
/** Confirm the open review and close the dialog. */
async function finishImport(dialog, text) {
  await dialog.locator("[data-import-confirm]").click();
  await dialog.locator("[data-import-done]").getByText(text).waitFor();
  await dialog.getByRole("button", { name: "Done" }).click();
}
const openList = (dialog, name) => dialog.locator(`[data-import-${name}] > summary`).click();
const selection = (dialog) => dialog.locator("[data-import-selection]").innerText();
const titles = () => rows().filter((r) => !r.purge_pending).map((r) => r.title).sort();

test("a reused note stays flagged on every later import that maps its target elsewhere", async (t) => {
  const page = await openApp(t);
  const archive = await archiveOf(page, [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]]);
  await finishImport(await chooseArchive(page, archive), "Imported 2 notes.");
  let dialog = await chooseArchive(page, archive);
  await openList(dialog, "exact");
  await dialog.getByLabel("Choice for Target").selectOption("import");
  await dialog.locator("[data-import-reuse-warnings]").getByText("Source").waitFor();
  await finishImport(dialog, "Imported 1 note · reused 1 existing note.");
  // Both are reused now, and Source still links to the first Target.
  dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-counts]").waitFor();
  assert.equal((await counts(dialog))["Already in this library, unchanged"], 2);
  await dialog.locator("[data-import-reuse-warnings]").getByText("Source").waitFor();
});

test("importing a permanently deleted note again doesn't claim to repair its old links", async (t) => {
  const page = await openApp(t);
  const source = await archiveOf(page, [[1, "Source", `To ${link("T", hex(2))}\n`]]);
  const target = await archiveOf(page, [[2, "Target"]]);
  const both = await archiveOf(page, [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]]);
  await finishImport(await chooseArchive(page, source), "Imported 1 note.");
  let dialog = await chooseArchive(page, target);
  await dialog.locator("[data-import-fills]").waitFor();
  await finishImport(dialog, "Imported 1 note.");
  const deleted = rows().find((r) => r.title === "Target").id;
  await api(`/notes/${deleted}`, "DELETE");
  await api(`/notes/${deleted}/permanent`, "DELETE");
  getSqlite().prepare("DELETE FROM notes WHERE id = ?").run(deleted);

  dialog = await chooseArchive(page, both);
  await dialog.locator("[data-import-counts]").waitFor();
  assert.equal(await dialog.locator("[data-import-fills]").count(), 0);
  // The stored link leads nowhere, whether or not Target comes back.
  const broken = dialog.locator("[data-import-reuse-broken]");
  await broken.getByText("1 reused note keeps a link that leads nowhere").waitFor();
  assert.equal(await broken.getByRole("listitem").innerText(), "Source");
  assert.equal(await dialog.locator("[data-import-reuse-warnings]").count(), 0);
  await openList(dialog, "new");
  await dialog.getByLabel("Choice for Target").selectOption("skip");
  await broken.waitFor();
  await dialog.getByLabel("Choice for Target").selectOption("import");
  await finishImport(dialog, "Imported 1 note · reused 1 existing note.");
  assert.notEqual(rows().find((r) => r.title === "Target").id, deleted);
});

test("an untouched copy is offered for reuse when the original was edited", async (t) => {
  reset();
  const original = await api("/notes", "POST", { title: "Plan", markdown: "Archived" });
  const page = await openApp(t);
  const archive = await exportArchive(page);
  await api(`/notes/${original._id}`, "PUT", { markdown: "Edited" });
  let dialog = await chooseArchive(page, archive);
  await dialog.getByLabel("Choice for Plan").selectOption("import");
  // The import is saved, but its confirmation never arrives.
  const lost = (route) => route.abort();
  await page.route("**/api/library/imports/*/commit", async (route) => {
    await api(new URL(route.request().url()).pathname.replace("/api", ""), "POST");
    await route.abort();
  });
  await page.route(/\/api\/library\/imports\/[0-9a-f]{32}$/, (route) =>
    route.request().method() === "GET" ? lost(route) : route.fallback(),
  );
  await dialog.locator("[data-import-confirm]").click();
  await dialog.getByRole("alert").getByText("couldn’t confirm the import").waitFor({ timeout: 30000 });
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.unroute("**/api/library/imports/*/commit");
  assert.equal(rows().length, 2);

  dialog = await chooseArchive(page, archive);
  await openList(dialog, "exact");
  const choice = dialog.getByLabel("Choice for Plan");
  assert.equal(await choice.inputValue(), "reuse");
  assert.deepEqual(await choice.locator("option").allInnerTexts(), ["Reuse unchanged", "Import as copy", "Skip"]);
  await finishImport(dialog, "No new notes imported · reused 1 existing note.");
  assert.equal(rows().length, 2);
});

test("any new note can be left out, and links to it are reported", async (t) => {
  const page = await openApp(t);
  const archive = await archiveOf(
    page,
    [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"], [3, "Other"], [4, "Binned", "b", true]],
    true,
  );
  const dialog = await chooseArchive(page, archive);
  const confirm = dialog.locator("[data-import-confirm]");
  await openList(dialog, "new");
  assert.equal(await confirm.innerText(), "Import 3 notes");
  assert.equal(await dialog.getByLabel("Choice for Binned").count(), 0);
  // By keyboard: the control is a native select.
  await dialog.getByLabel("Choice for Target").focus();
  await page.keyboard.press("S");
  assert.equal(await dialog.getByLabel("Choice for Target").inputValue(), "skip");
  assert.equal(await confirm.innerText(), "Import 2 notes");
  assert.equal(await selection(dialog), "Importing 2 notes and leaving out 2.");
  assert.equal((await counts(dialog))["Notes with links to notes not imported"], 1);
  await dialog.locator("[data-import-unresolved]").getByText("1 note links to notes that won’t be imported").waitFor();
  // Trash joins the same list once it's ticked.
  await dialog.getByRole("checkbox", { name: "Import 1 note from Trash" }).check();
  await dialog.getByLabel("Choice for Binned").waitFor();
  assert.equal(await selection(dialog), "Importing 3 notes (1 in Trash) and leaving out 1.");
  await dialog.getByRole("button", { name: "Skip all new notes" }).click();
  assert.equal(await selection(dialog), "Every note is left out.");
  assert.equal(await confirm.isDisabled(), true);
  assert.equal(await confirm.innerText(), "Nothing to import");
  assert.equal((await counts(dialog))["Notes with links to notes not imported"], 0);
  await dialog.getByLabel("Choice for Source").selectOption("import");
  await dialog.getByLabel("Choice for Binned").selectOption("import");
  await finishImport(dialog, "Imported 2 notes (1 in Trash).");
  assert.deepEqual(titles(), ["Binned", "Source"]);
});

test("choices survive a stale preview only while they still mean the same", async (t) => {
  const page = await openApp(t);
  const keep = await archiveOf(page, [[1, "Arrives"], [4, "Skipped"]]);
  const archive = await archiveOf(page, [[1, "Arrives"], [2, "Left out"], [3, "Wanted"], [4, "Skipped"]]);
  const dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  await dialog.getByLabel("Choice for Left out").selectOption("skip");
  await dialog.getByRole("button", { name: "Import all new notes" }).click();
  await dialog.getByLabel("Choice for Left out").selectOption("skip");
  await dialog.getByLabel("Choice for Skipped").selectOption("skip");
  // Another window imports two of the notes first.
  const other = await openApp(t);
  await finishImport(await chooseArchive(other, keep), "Imported 2 notes.");
  await dialog.locator("[data-import-confirm]").click();
  await dialog.locator("[data-import-notice]").getByText("Another import finished").waitFor();
  // The note that arrived is reused, not copied because it was chosen as new.
  assert.equal(await selection(dialog), "Importing 1 note, reusing 1 and leaving out 2.");
  await openList(dialog, "new");
  assert.equal(await dialog.getByLabel("Choice for Left out").inputValue(), "skip");
  // Skip stays, although the note now matches one here.
  await openList(dialog, "exact");
  assert.equal(await dialog.getByLabel("Choice for Skipped").inputValue(), "skip");
  await finishImport(dialog, "Imported 1 note · reused 1 existing note.");
  assert.deepEqual(titles(), ["Arrives", "Skipped", "Wanted"]);
});

test("choices survive the return to review after an unreadable note", async (t) => {
  const page = await openApp(t);
  const archive = await archiveOf(page, [
    [1, "Dense", link("Fine", hex(2))],
    [2, "Fine"],
    [3, "Left out"],
  ]);
  let commits = 0;
  await page.route("**/api/library/imports/*/commit", (route) =>
    ++commits === 1
      ? route.fulfill({ status: 422, json: { error: "Unreadable", code: "IMPORT_NOTE_UNREADABLE", notes: [hex(1)] } })
      : route.fallback(),
  );
  const dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  await dialog.getByLabel("Choice for Left out").selectOption("skip");
  await dialog.getByRole("button", { name: "Import 2 notes" }).click();
  await dialog.locator("[data-import-notice]").getByText("1 note couldn’t be imported").waitFor();
  assert.equal(await selection(dialog), "Importing 1 note and leaving out 1.");
  await finishImport(dialog, "Imported 1 note.");
  assert.deepEqual(titles(), ["Fine"]);
});

test("every list pages through a library of 10,000 notes", async (t) => {
  const page = await openApp(t, { timeout: 60000 });
  const count = 10_000;
  const archive = await archiveOf(page, Array.from({ length: count }, (_, i) => [i + 1, `Note ${i + 1}`, "tiny"]));
  let dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  const list = dialog.locator("[data-import-new]");
  const items = list.getByRole("listitem");
  assert.equal(await items.count(), 100);
  const more = list.getByRole("button", { name: /^Show more/ });
  assert.equal(await more.innerText(), "Show more (9,900)");
  await dialog.getByLabel("Choice for Note 7", { exact: true }).selectOption("skip");
  await more.focus();
  await page.keyboard.press("Enter");
  // Keyboard focus continues at the first note that appeared.
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Choice for Note 101");
  assert.equal(await items.count(), 600);
  while (await more.count()) await more.click();
  assert.equal(await items.count(), count);
  // With every row rendered, a choice still answers promptly.
  const took = await page.evaluate(async () => {
    const select = document.querySelector('[aria-label="Choice for Note 10000"]');
    const start = performance.now();
    select.value = "skip";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    return performance.now() - start;
  });
  t.diagnostic(`one choice among 10,000 rows took ${Math.round(took)} ms`);
  assert.ok(took < 1500, `${took} ms`);
  assert.equal(await selection(dialog), "Importing 9,998 notes and leaving out 2.");
  assert.equal(await dialog.getByLabel("Choice for Note 7", { exact: true }).inputValue(), "skip");
  await finishImport(dialog, "Imported 9,998 notes.");
  assert.equal(rows().length, count - 2);
  assert.ok(!titles().includes("Note 7") && !titles().includes("Note 10000"));

  // Changed and unchanged notes page the same way.
  getSqlite().exec("UPDATE notes SET markdown = 'edited', updated_at = updated_at + 1 WHERE created_at <= 5000");
  dialog = await chooseArchive(page, archive);
  const divergent = dialog.locator("[data-import-divergent]");
  await divergent.getByRole("button", { name: "Skip all changed notes" }).click();
  await divergent.getByRole("button", { name: /^Show more/ }).click();
  assert.equal(await divergent.getByRole("listitem").count(), 600);
  await dialog.getByLabel("Choice for Note 300", { exact: true }).selectOption("import");
  await openList(dialog, "exact");
  const exact = dialog.locator("[data-import-exact]");
  await exact.getByRole("button", { name: "Skip all unchanged notes" }).click();
  await exact.getByRole("button", { name: /^Show more/ }).click();
  await dialog.getByLabel("Choice for Note 5400", { exact: true }).selectOption("reuse");
  assert.equal(await selection(dialog), "Importing 3 notes (1 as a copy), reusing 1 and leaving out 9,996.");
});

test("rejected notes and link warnings page too, and say how many remain", async (t) => {
  const page = await openApp(t, { timeout: 60000 });
  const notes = [[1, "Hub", "h"]];
  for (let i = 2; i <= 131; i++) notes.push([i, `Spoke ${i}`, link("Hub", hex(1))]);
  const archive = await archiveOf(page, notes);
  await finishImport(await chooseArchive(page, archive), "Imported 131 notes.");
  let dialog = await chooseArchive(page, archive);
  await openList(dialog, "exact");
  await dialog.getByLabel("Choice for Hub").selectOption("import");
  const warnings = dialog.locator("[data-import-reuse-warnings]");
  await warnings.getByText("130 reused notes").waitFor();
  assert.equal(await warnings.getByRole("listitem").count(), 100);
  await warnings.getByRole("button", { name: "Show more (30)" }).click();
  assert.equal(await warnings.getByRole("listitem").count(), 130);
  await page.waitForFunction(() => document.activeElement?.textContent === "Spoke 102");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // The commit can't read any spoke: all of them are rejected.
  reset();
  await page.route("**/api/library/imports/*/commit", (route) =>
    route.fulfill({
      status: 422,
      json: { error: "Unreadable", code: "IMPORT_NOTE_UNREADABLE", notes: notes.slice(1).map(([n]) => hex(n)) },
    }),
  );
  dialog = await chooseArchive(page, archive);
  await dialog.getByRole("button", { name: "Import 131 notes" }).click();
  const rejected = dialog.locator("[data-import-rejected]");
  await rejected.getByText("130 notes can’t be imported").waitFor();
  assert.equal(await rejected.getByRole("listitem").count(), 100);
  await rejected.getByRole("button", { name: "Show more (30)" }).click();
  assert.equal(await rejected.getByRole("listitem").count(), 130);
});

test("a reused note whose links still work isn't flagged when its target stays out", async (t) => {
  const page = await openApp(t);
  const both = [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]];
  const archive = await archiveOf(page, both);
  const withoutTarget = await archiveOf(page, both.slice(0, 1));
  await finishImport(await chooseArchive(page, archive), "Imported 2 notes.");
  const flags = (dialog) => dialog.locator("[data-import-reuse-warnings], [data-import-reuse-broken]").count();
  const review = async (bytes) => {
    const dialog = await chooseArchive(page, bytes);
    await dialog.locator("[data-import-counts]").waitFor();
    return dialog;
  };
  // The archive omits Target, which an earlier import brought in.
  let dialog = await review(withoutTarget);
  assert.equal(await flags(dialog), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  // Target is in Trash here: nothing false, until a copy is chosen.
  const target = rows().find((r) => r.title === "Target").id;
  await api(`/notes/${target}`, "DELETE");
  dialog = await review(archive);
  assert.equal(await flags(dialog), 0);
  await dialog.getByLabel("Choice for Target").selectOption("skip");
  assert.equal(await flags(dialog), 0);
  await dialog.getByLabel("Choice for Target").selectOption("import");
  const warning = dialog.locator("[data-import-reuse-warnings]");
  await warning.getByText("1 reused note keeps its links. At least one leads to another version").waitFor();
  assert.equal(await dialog.locator("[data-import-reuse-broken]").count(), 0);
});

test("a new note that fills a placeholder clears the broken link warning", async (t) => {
  const page = await openApp(t);
  const both = [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]];
  const archive = await archiveOf(page, both);
  const source = await archiveOf(page, both.slice(0, 1));
  await finishImport(await chooseArchive(page, source), "Imported 1 note.");
  const dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  const broken = dialog.locator("[data-import-reuse-broken]");
  assert.equal(await broken.count(), 0);
  await dialog.locator("[data-import-fills]").waitFor();
  await dialog.getByLabel("Choice for Target").selectOption("skip");
  await broken.getByText("Source").waitFor();
  assert.equal(await dialog.locator("[data-import-fills]").count(), 0);
});

test("a repair promised in the preview is withdrawn if the ID is taken before confirming", async (t) => {
  const page = await openApp(t);
  const both = [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]];
  const archive = await archiveOf(page, both);
  const source = await archiveOf(page, both.slice(0, 1));
  await finishImport(await chooseArchive(page, source), "Imported 1 note.");
  const [, placeholder] = rows()[0].markdown.match(/inkleaf:note\/([0-9a-f]{24})/);
  const dialog = await chooseArchive(page, archive);
  const fills = dialog.locator("[data-import-fills]");
  await fills.waitFor();
  // Another process takes the ID and deletes that note.
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'T', '', '[]', 'default', 1, 1)")
    .run(placeholder);
  getSqlite().prepare("DELETE FROM notes WHERE id = ?").run(placeholder);
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.getByText("1 note changed since the preview. Nothing was imported.").waitFor();
  await fills.waitFor({ state: "detached" });
  assert.equal(rows().length, 1);
  await dialog.locator("[data-import-reuse-broken]").getByText("Source").waitFor();
  await dialog.getByRole("button", { name: "Import 1 note" }).click();
  await dialog.locator("[data-import-done]").getByText("Imported 1 note · reused 1 existing note.").waitFor();
  assert.equal(row(placeholder), undefined);
});

test("the archive summary counts notes that can't be imported where they belong", async (t) => {
  const page = await openApp(t);
  reset();
  await api("/notes", "POST", { title: "Fine", markdown: "fine" });
  const add = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at) VALUES (?, ?, '', '[]', 'default', 1, 1, ?, ?)",
  );
  const long = "x".repeat(1024 * 1024 + 1);
  add.run(hex(1), long, 1, 1);
  await page.reload();
  let archive = await exportArchive(page, true);
  let dialog = await chooseArchive(page, archive);
  const summary = dialog.locator("[data-import-summary]");
  assert.match(await summary.innerText(), /holds 2 notes: 1 active note and 1 in Trash\.$/);
  // The only note in Trash can't be imported, so there's nothing to include.
  assert.equal(await dialog.getByRole("checkbox").count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  getSqlite().prepare("UPDATE notes SET deleted = 0, deleted_at = NULL WHERE id = ?").run(hex(1));
  await page.reload();
  archive = await exportArchive(page);
  dialog = await chooseArchive(page, archive);
  assert.match(await summary.innerText(), /holds 2 notes: 2 active notes and 0 in Trash\.$/);
});

test("notes with the same title have distinct rows and names", async (t) => {
  const page = await openApp(t);
  reset();
  insertNotes([[1, "Plan"], [2, "plan "], [3, "Plan"], [4, "Alone"], [5, ""], [6, "Untitled"]]);
  const set = getSqlite().prepare("UPDATE notes SET updated_at = ? WHERE id = ?");
  set.run(Date.UTC(2026, 2, 2, 9, 30), hex(1));
  set.run(Date.UTC(2026, 2, 2, 9, 30, 20), hex(2));
  set.run(Date.UTC(2026, 2, 2, 11, 45), hex(3));
  await page.reload();
  const archive = await exportArchive(page);
  reset();
  const dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  const list = dialog.locator("[data-import-new]");
  const names = await list.getByRole("combobox").evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")));
  assert.equal(new Set(names.map((n) => n.toLowerCase().replace(/\s+/g, " "))).size, 6, names.join("\n"));
  const shown = await list.getByRole("listitem").evaluateAll((all) =>
    all.map((el) => [...el.querySelectorAll("span")].map((s) => s.textContent.trim().toLowerCase()).join(" ")),
  );
  assert.equal(new Set(shown).size, 6, shown.join("\n"));
  assert.ok(names.includes("Choice for Alone"), "a unique title needs nothing more");
  assert.ok(names.some((n) => /11:45|:45/.test(n) && !n.includes("ID")), "the time is enough");
  assert.equal(names.filter((n) => n.includes("ID 000001") || n.includes("ID 000002")).length, 2);
});

test("only new notes being imported are listed as sharing a title", async (t) => {
  const page = await openApp(t);
  const archive = await archiveOf(page, [[1, "One"], [2, "Two"]]);
  insertNotes([[11, "One", "other"], [12, "Two", "other"]]);
  const dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  await dialog.locator("[data-import-same-title]").getByText("2 new notes share").waitFor();
  await dialog.getByLabel("Choice for One").selectOption("skip");
  await openList(dialog, "same-title");
  assert.deepEqual(await dialog.locator("[data-import-same-title]").getByRole("listitem").allInnerTexts(), ["Two"]);
  await dialog.getByLabel("Choice for Two").selectOption("skip");
  await dialog.locator("[data-import-same-title]").waitFor({ state: "detached" });
});

test("a note going to Trash isn't said to make earlier links work", async (t) => {
  const page = await openApp(t);
  const source = await archiveOf(page, [[1, "Source", `To ${link("T", hex(2))}\n`]]);
  const target = await archiveOf(page, [[2, "Target", "t", true], [3, "Other"]], true);
  await finishImport(await chooseArchive(page, source), "Imported 1 note.");
  const dialog = await chooseArchive(page, target);
  await dialog.getByRole("checkbox", { name: "Import 1 note from Trash" }).check();
  await dialog.getByRole("button", { name: "Import 2 notes" }).waitFor();
  assert.equal(await dialog.locator("[data-import-fills]").count(), 0);
  // It does take the ID, so restoring it makes the link work.
  await finishImport(dialog, "Imported 2 notes (1 in Trash).");
  assert.ok(rows().find((r) => r.title === "Source").markdown.includes(rows().find((r) => r.title === "Target").id));
});
