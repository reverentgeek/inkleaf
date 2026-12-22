import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { unzipSync } from "fflate";
import {
  IMPORT_REQUEST_LIMIT_BYTES,
  MANIFEST_PATH,
  importRequestBytes,
  notePath,
  validateLibraryManifest,
} from "@inkleaf/library-archive";
import { libraryRoundTripFixtures } from "@inkleaf/library-archive/fixtures";

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../backend/dist/app.js");
const { getSqlite } = await import("../../backend/dist/db/sqlite.js");
const { activeExportJobs } = await import(
  "../../backend/dist/services/library-export.service.js"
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

async function openApp(t) {
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.unrouteAll({ behavior: t.passed ? "wait" : "ignoreErrors" });
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(5000);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      const response = await route.fetch({
        url: base + url.pathname + url.search,
      });
      return route.fulfill({ response });
    }
    if (url.pathname !== "/" && !url.pathname.startsWith("/assets/"))
      return route.abort();
    const file = url.pathname === "/" ? "/index.html" : url.pathname;
    return route.fulfill({
      path: fileURLToPath(new URL("../dist" + file, import.meta.url)),
    });
  });
  await page.goto("http://localhost:5173/");
  await page.locator("[data-note-row]").first().waitFor();
  return page;
}

async function downloadArchive(page, action) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    action(),
  ]);
  assert.match(download.suggestedFilename(), /^inkleaf-library-\d{4}-\d{2}-\d{2}\.zip$/);
  const bytes = await readFile(await download.path());
  return unzipSync(new Uint8Array(bytes));
}

function readManifest(entries) {
  const manifest = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(entries[MANIFEST_PATH]),
  );
  const result = validateLibraryManifest(manifest);
  assert.deepEqual(result.ok ? [] : result.issues, []);
  // Exactly the manifest and one body per listed note. Nothing else.
  assert.deepEqual(
    Object.keys(entries).sort(),
    [MANIFEST_PATH, ...manifest.notes.map((n) => n.path)].sort(),
  );
  // Each entry's length and digest describe the archived bytes.
  for (const note of manifest.notes) {
    const body = entries[note.path];
    assert.equal(note.bytes, body.length, note.path);
    assert.equal(note.sha256, createHash("sha256").update(body).digest("hex"), note.path);
  }
  return manifest;
}

function reset() {
  getSqlite().exec("DELETE FROM notes");
}

test("the UI exports a valid archive with exact bodies and opt-in Trash", async (t) => {
  reset();
  const created = [];
  for (const f of libraryRoundTripFixtures)
    created.push(
      await api("/notes", "POST", { title: f.title, markdown: f.markdown, tags: f.tags }),
    );
  // A revision, a trashed note and a pending purge stay out unless allowed.
  await api(`/notes/${created[1]._id}`, "PUT", { markdown: "Old revision" });
  await api(`/notes/${created[1]._id}`, "PUT", {
    markdown: libraryRoundTripFixtures[1].markdown,
  });
  const trashed = await api("/notes", "POST", { title: "Binned", markdown: "In Trash\r\n" });
  await api(`/notes/${trashed._id}`, "DELETE");
  const purged = await api("/notes", "POST", { title: "Purged", markdown: "Purged body" });
  await api(`/notes/${purged._id}`, "DELETE");
  await api(`/notes/${purged._id}/permanent`, "DELETE");

  const page = await openApp(t);
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.getByText("isn’t a full device backup").waitFor();
  await dialog.getByText("Atlas is offline").waitFor();
  const trashBox = dialog.getByLabel("Include 1 note in Trash");
  assert.equal(await trashBox.isChecked(), false);
  const count = libraryRoundTripFixtures.length;

  // Default: active notes only.
  let entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: `Export ${count} notes` }).click(),
  );
  await dialog.getByRole("status").getByText(`Exported ${count} notes`).waitFor();
  let manifest = readManifest(entries);
  assert.equal(manifest.includesTrash, false);
  assert.equal(manifest.notes.length, count);
  for (const [i, fixture] of libraryRoundTripFixtures.entries()) {
    const note = manifest.notes.find((n) => n.id === created[i]._id);
    assert.ok(note, fixture.name);
    assert.equal(note.path, notePath(fixture.title, note.id));
    assert.equal(note.title, fixture.title);
    assert.deepEqual(note.tags, fixture.tags);
    assert.equal(note.deletedAt, null);
    assert.equal(note.updatedAt, (await api(`/notes/${note.id}`)).updatedAt);
    assert.deepEqual(
      Buffer.from(entries[note.path]),
      Buffer.from(fixture.markdown, "utf8"),
      fixture.name,
    );
  }
  const everything = Object.values(entries)
    .map((bytes) => Buffer.from(bytes).toString("utf8"))
    .join("\n");
  for (const excluded of ["Old revision", "In Trash", "Purged body", "embedding", "dirty"])
    assert.ok(!everything.includes(excluded), excluded);
  await dialog.getByRole("button", { name: "Done" }).click();
  await dialog.waitFor({ state: "detached" });

  // Opt in to Trash.
  await page.getByRole("button", { name: "Export library" }).click();
  await dialog.getByLabel("Include 1 note in Trash").check();
  entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: `Export ${count + 1} notes` }).click(),
  );
  await dialog.getByText("(1 from Trash)").waitFor();
  manifest = readManifest(entries);
  assert.equal(manifest.includesTrash, true);
  const binned = manifest.notes.find((n) => n.id === trashed._id);
  assert.match(binned.deletedAt, /Z$/);
  assert.deepEqual(Buffer.from(entries[binned.path]), Buffer.from("In Trash\r\n"));
  assert.ok(!manifest.notes.some((n) => n.id === purged._id));
  assert.equal(activeExportJobs(), 0);
});

test("unsaved drafts are listed and only saved versions are exported", async (t) => {
  reset();
  const note = await api("/notes", "POST", { title: "Saved title", markdown: "Saved body\n" });
  const page = await openApp(t);
  await page.route(`**/api/notes/${note._id}`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 500, json: { error: "Unavailable" } })
      : route.fallback(),
  );
  await page.locator("[data-note-row]").filter({ hasText: "Saved title" }).click();
  await page.getByPlaceholder("Note title").fill("Draft title");
  await page.getByText("Save failed", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.getByRole("button", { name: "Export 1 note" }).click();
  const list = dialog.getByRole("list", { name: "Notes with unsaved changes" });
  await list.getByText("Draft title").waitFor();
  await list.getByText("Save failed").waitFor();
  // Cancel returns to the options without exporting anything.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByRole("button", { name: "Export 1 note" }).click();

  const entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: "Export saved versions" }).click(),
  );
  const manifest = readManifest(entries);
  assert.equal(manifest.notes[0].title, "Saved title");
  assert.equal(Buffer.from(entries[manifest.notes[0].path]).toString(), "Saved body\n");
  // The draft is still waiting for Retry.
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByText("Save failed", { exact: true }).waitFor();
});

test("cancelling releases the snapshot and downloads nothing", async (t) => {
  reset();
  for (let i = 0; i < 3; i++)
    await api("/notes", "POST", { title: `Note ${i}`, markdown: `Body ${i}` });
  const page = await openApp(t);
  let downloads = 0;
  page.on("download", () => downloads++);
  const held = Promise.withResolvers();
  const requested = Promise.withResolvers();
  await page.route("**/api/library/exports/*?cursor=*", async (route) => {
    requested.resolve();
    await held.promise;
    await route.abort().catch(() => {});
  });
  const deleted = page.waitForRequest(
    (r) => r.method() === "DELETE" && r.url().includes("/api/library/exports/"),
  );
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.getByRole("button", { name: "Export 3 notes" }).click();
  await requested.promise;
  await dialog.getByText("Exporting 0 of 3 notes").waitFor();
  await dialog.getByRole("button", { name: "Cancel export" }).click();
  held.resolve();
  await deleted;
  await dialog.getByRole("button", { name: "Export 3 notes" }).waitFor();
  await page.waitForTimeout(200);
  assert.equal(downloads, 0);
  assert.equal(activeExportJobs(), 0);
});

test("a library over the limit fails visibly before any download", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Only", markdown: "x" });
  const page = await openApp(t);
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.route("**/api/library/exports", (route) =>
    route.fulfill({
      status: 413,
      json: { error: "Too large", code: "EXPORT_TOO_LARGE" },
    }),
  );
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.getByRole("button", { name: "Export 1 note" }).click();
  await dialog
    .getByRole("alert")
    .getByText("larger than one archive supports")
    .waitFor();
  assert.equal(downloads, 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
});

test("a lost page reply is retried with the same cursor", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Retried", markdown: "Exact\r\nbytes" });
  const page = await openApp(t);
  const cursors = [];
  await page.route("**/api/library/exports/*?cursor=*", async (route) => {
    const url = new URL(route.request().url());
    cursors.push(url.searchParams.get("cursor"));
    // The server serves the page, then the connection drops before the reply.
    const response = await route.fetch({ url: base + url.pathname + url.search });
    if (cursors.length === 1) return route.abort("connectionreset");
    return route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  const entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: "Export 1 note" }).click(),
  );
  const manifest = readManifest(entries);
  assert.deepEqual(cursors, ["0", "0"]);
  assert.equal(Buffer.from(entries[manifest.notes[0].path]).toString(), "Exact\r\nbytes");
  await dialog.getByRole("status").getByText("Exported 1 note").waitFor();
  assert.equal(activeExportJobs(), 0);
});

test("Escape while saving pending edits stops before any snapshot", async (t) => {
  reset();
  const note = await api("/notes", "POST", { title: "Pending", markdown: "Body" });
  const page = await openApp(t);
  let downloads = 0;
  let snapshots = 0;
  page.on("download", () => downloads++);
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/library/exports")) snapshots++;
  });
  const held = Promise.withResolvers();
  const saving = Promise.withResolvers();
  await page.route(`**/api/notes/${note._id}`, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    saving.resolve();
    await held.promise;
    await route.fallback();
  });
  await page.locator("[data-note-row]").filter({ hasText: "Pending" }).click();
  await page.getByPlaceholder("Note title").fill("Pending edit");
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.getByRole("button", { name: "Export 1 note" }).click();
  await saving.promise;
  await dialog.getByText("Saving pending edits").waitFor();
  await page.keyboard.press("Escape");
  held.resolve();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Export 1 note" }).waitFor();
  await page.waitForTimeout(200);
  assert.equal(snapshots, 0);
  assert.equal(downloads, 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
});

test("notes too large to import are listed before any snapshot, then exported or cancelled", async (t) => {
  reset();
  const small = await api("/notes", "POST", { title: "Small", markdown: "fits\n" });
  const record = (await api(`/notes/${small._id}`));
  const shape = {
    id: small._id,
    title: "Wide!",
    markdown: "",
    tags: [],
    notebookId: "default",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: null,
  };
  const room = IMPORT_REQUEST_LIMIT_BYTES - importRequestBytes(shape);
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, '[]', 'default', ?, ?)",
  );
  const at = Date.parse(record.updatedAt);
  // Over the limit as text, and under 5 MB of UTF-8 but over once JSON
  // escapes every line break.
  const wide = "w".repeat(room + 1);
  const lines = "\n".repeat(Math.ceil(room / 2) + 1);
  insert.run("a".repeat(24), "Wide!", wide, at, at);
  insert.run("b".repeat(24), "Lines", lines, at, at);
  insert.run("c".repeat(24), "Edge!", "e".repeat(room), at, at);

  const page = await openApp(t);
  let downloads = 0;
  let snapshots = 0;
  page.on("download", () => downloads++);
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/library/exports")) snapshots++;
  });
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });

  // Cancel: no snapshot, no download, the options return.
  await dialog.getByRole("button", { name: "Export 4 notes" }).click();
  const list = dialog.getByRole("list", { name: "Notes too large to import" });
  await list.waitFor();
  await dialog.getByText("2 notes are too large to import back into Inkleaf").waitFor();
  await dialog.getByText("Escaping counts toward that limit").waitFor();
  await dialog.getByText("The archive still includes these notes in full").waitFor();
  // Each row shows the import request size and how far it's over.
  const report = await api("/library/preflight?includeTrash=false");
  const over = (n) => n.requestBytes - IMPORT_REQUEST_LIMIT_BYTES;
  assert.deepEqual(
    await list.locator("li > span:last-child").allTextContents(),
    report.tooLargeToImport.notes.map(
      (n) => `${(n.requestBytes / 1048576).toFixed(2)} MB as JSON, ${over(n)} ${over(n) === 1 ? "byte" : "bytes"} over`,
    ),
  );
  // Largest import request first. Escaped line breaks make "Lines" larger.
  assert.deepEqual(await list.locator("li > span:first-child").allTextContents(), [
    "Lines",
    "Wide!",
  ]);
  // The warning comes from the read-only preflight. No job exists yet.
  assert.equal(snapshots, 0);
  assert.equal(activeExportJobs(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByRole("button", { name: "Export 4 notes" }).waitFor();
  assert.equal(downloads, 0);
  assert.equal(snapshots, 0);

  // Continue: the archive includes every note, oversized ones in full.
  await dialog.getByRole("button", { name: "Export 4 notes" }).click();
  await list.waitFor();
  await page.waitForTimeout(200);
  assert.equal(downloads, 0, "nothing is saved before the user chooses");
  assert.equal(snapshots, 0, "no snapshot before the user chooses");
  const entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: "Export anyway" }).click(),
  );
  await dialog.getByRole("status").getByText("Exported 4 notes").waitFor();
  const manifest = readManifest(entries);
  const byTitle = Object.fromEntries(manifest.notes.map((n) => [n.title, n]));
  assert.equal(byTitle["Wide!"].bytes, wide.length);
  assert.equal(byTitle["Lines"].bytes, lines.length);
  assert.ok(lines.length < IMPORT_REQUEST_LIMIT_BYTES);
  assert.equal(Buffer.from(entries[byTitle["Lines"].path]).toString(), lines);
  assert.equal(activeExportJobs(), 0);

  // Escape during the warning cancels too.
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Export library" }).click();
  await dialog.getByRole("button", { name: "Export 4 notes" }).click();
  await list.waitFor();
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Export 4 notes" }).waitFor();
  assert.equal(activeExportJobs(), 0);
  assert.equal(downloads, 1);
  assert.equal(snapshots, 1);

  // If the oversized set changes after the warning, the export stops.
  await dialog.getByRole("button", { name: "Export 4 notes" }).click();
  await list.waitFor();
  insert.run("d".repeat(24), "Grown", "g".repeat(room + 50), at, at);
  await dialog.getByRole("button", { name: "Export anyway" }).click();
  await dialog
    .getByRole("alert")
    .getByText("list of notes too large to import is out of date")
    .waitFor();
  assert.equal(snapshots, 2);
  await until(() => activeExportJobs() === 0);
  assert.equal(downloads, 1);

  // Trying again shows the new set. The sidebar hasn't loaded the note
  // inserted behind its back, so the button count is unchanged.
  await dialog.getByRole("button", { name: "Try again" }).click();
  await dialog.getByRole("button", { name: "Export 4 notes" }).click();
  await dialog.getByText("3 notes are too large to import back into Inkleaf").waitFor();
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Export 4 notes" }).waitFor();
});

async function until(check) {
  for (let i = 0; i < 150 && !check(); i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.ok(check());
}

test("leaving the page mid-export releases the snapshot with a keepalive DELETE", async (t) => {
  reset();
  for (let i = 0; i < 3; i++)
    await api("/notes", "POST", { title: `Note ${i}`, markdown: `Body ${i}` });
  const page = await openApp(t);
  const held = Promise.withResolvers();
  const requested = Promise.withResolvers();
  await page.route("**/api/library/exports/*?cursor=*", async (route) => {
    requested.resolve();
    await held.promise;
    await route.abort().catch(() => {});
  });
  // Record the init of every DELETE the app sends.
  await page.evaluate(() => {
    const original = window.fetch;
    window.__deletes = [];
    window.fetch = (input, init) => {
      if (init?.method === "DELETE")
        window.__deletes.push({ url: String(input), keepalive: init.keepalive === true });
      return original(input, init);
    };
  });
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.getByRole("button", { name: "Export 3 notes" }).click();
  await requested.promise;
  assert.equal(activeExportJobs(), 1);
  // Closing or reloading runs no cleanup code, only pagehide. Playwright
  // can't intercept requests sent during a real unload, so dispatch the event.
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })),
  );
  await until(() => activeExportJobs() === 0);
  const deletes = await page.evaluate(() => window.__deletes);
  assert.equal(deletes.length, 1);
  assert.match(deletes[0].url, /\/api\/library\/exports\/[0-9a-f]{32}$/);
  assert.equal(deletes[0].keepalive, true);
  held.resolve();
  await dialog.getByRole("alert").waitFor();
});
