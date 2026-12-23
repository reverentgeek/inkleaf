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

async function openApp(t, timeoutMs = 5000) {
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.unrouteAll({ behavior: t.passed ? "wait" : "ignoreErrors" });
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(timeoutMs);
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

test("notes too large for one JSON request export without a warning", async (t) => {
  reset();
  const small = await api("/notes", "POST", { title: "Small", markdown: "fits\n" });
  const record = await api(`/notes/${small._id}`);
  const shape = {
    id: small._id,
    title: "Lines",
    markdown: "",
    tags: [],
    notebookId: "default",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: null,
  };
  const room = IMPORT_REQUEST_LIMIT_BYTES - importRequestBytes(shape);
  // Under 5 MB of UTF-8, but over once JSON escapes every line break. An
  // import sends it in chunks, so the export no longer warns.
  const lines = "\n".repeat(Math.ceil(room / 2) + 1);
  const at = Date.parse(record.updatedAt);
  getSqlite()
    .prepare(
      "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'Lines', ?, '[]', 'default', ?, ?)",
    )
    .run("b".repeat(24), lines, at, at);
  const page = await openApp(t);
  let preflights = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/library/preflight")) preflights++;
  });
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  const entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: "Export 2 notes" }).click(),
  );
  await dialog.getByRole("status").getByText("Exported 2 notes").waitFor();
  const manifest = readManifest(entries);
  const lined = manifest.notes.find((n) => n.title === "Lines");
  assert.equal(Buffer.from(entries[lined.path]).toString(), lines);
  assert.equal(preflights, 0);
  assert.equal(await dialog.getByText("too large to import").count(), 0);
  assert.equal(activeExportJobs(), 0);
});

test("notes over the 8 MB note limit are flagged before and after export", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Normal", markdown: "fits" });
  const at = Date.now();
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'From Atlas', ?, '[]', 'default', ?, ?)")
    .run("d".repeat(24), "x".repeat(8 * 1024 * 1024 + 1), at, at);
  const page = await openApp(t);
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.locator("[data-over-limit]").getByText("This note is larger than the 8 MB note limit").waitFor();
  await dialog.locator("[data-over-limit]").getByText("From Atlas").waitFor();
  const entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: "Export 2 notes" }).click(),
  );
  await dialog.locator("[data-over-limit]").getByText("1 note in this archive is larger").waitFor();
  const manifest = readManifest(entries);
  assert.equal(manifest.notes.find((n) => n.title === "From Atlas").bytes, 8 * 1024 * 1024 + 1);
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

test("metadata too large for an importable manifest stops the export", async (t) => {
  reset();
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, 'x', ?, 'default', ?, ?)",
  );
  // Each note is within the 1 MB metadata limit; together they pass 32 MB.
  for (let i = 0; i < 35; i++)
    insert.run((i + 1).toString(16).padStart(24, "0"), `Note ${i}`, JSON.stringify(["t".repeat(1_000_000 + i)]), 1_000 + i, 1_000 + i);
  // Opening the app loads all 35 MB, which can take a slow machine a while.
  const page = await openApp(t, 60000);
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await dialog.getByRole("button", { name: "Export 35 notes" }).click();
  const alert = dialog.getByRole("alert");
  await alert.getByText("more than the 32 MB one archive can hold").waitFor();
  await alert.getByText("Nothing was saved").waitFor();
  assert.equal(downloads, 0);
  assert.equal(activeExportJobs(), 0);
});

test("a note with too much metadata to import is named after the export", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Normal", markdown: "fits" });
  getSqlite()
    .prepare("INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, 'Tagged', 'x', ?, 'default', 1, 2)")
    .run("e".repeat(24), JSON.stringify(["t".repeat(1024 * 1024)]));
  const page = await openApp(t);
  page.setDefaultTimeout(30000);
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  const entries = await downloadArchive(page, () =>
    dialog.getByRole("button", { name: "Export 2 notes" }).click(),
  );
  assert.equal(readManifest(entries).notes.length, 2);
  const refused = dialog.locator("[data-export-refused]");
  await refused.getByText("1 note in this archive can’t be imported again").waitFor();
  assert.deepEqual(await refused.getByRole("listitem").allInnerTexts(), [
    "Tagged has a title or tags too long to import",
  ]);
});

test("in the desktop app, an unanswered save dialog can be cancelled and never disturbs a later export", async (t) => {
  reset();
  const note = await api("/notes", "POST", { title: "Saved title", markdown: "Saved body" });
  const page = await openApp(t);
  await page.route(`**/api/notes/${note._id}`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 500, json: { error: "Unavailable" } })
      : route.fallback(),
  );
  await page.locator("[data-note-row]").filter({ hasText: "Saved title" }).click();
  await page.getByPlaceholder("Note title").fill("Draft title");
  await page.getByText("Save failed", { exact: true }).waitFor();
  let snapshots = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/library/exports")) snapshots++;
  });
  // Stand in for Tauri: every native save dialog waits for the test.
  await page.evaluate(() => {
    window.isTauri = true;
    window.__saves = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 0,
      invoke: (command) =>
        command === "plugin:dialog|save"
          ? new Promise((resolve) => window.__saves.push(resolve))
          : Promise.reject(new Error(command)),
    };
  });
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  const start = dialog.getByRole("button", { name: "Export 1 note" });
  await start.click();
  await dialog.getByRole("button", { name: "Export saved versions" }).click();
  await page.waitForFunction(() => window.__saves.length === 1);
  assert.equal(await dialog.getByRole("button", { name: "Export saved versions" }).count(), 0);
  await dialog.getByRole("button", { name: "Cancel export" }).click();
  await start.click();
  await dialog.getByRole("button", { name: "Export saved versions" }).click();
  await page.waitForFunction(() => window.__saves.length === 2);
  // The abandoned dialog is answered: nothing starts and nothing changes.
  await page.evaluate(() => window.__saves[0]("/tmp/abandoned.zip"));
  await page.waitForTimeout(200);
  assert.equal(snapshots, 0);
  await dialog.getByRole("button", { name: "Cancel export" }).click();
  await start.waitFor();
});

test("notes import refuses because of their links are named after the export", async (t) => {
  reset();
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, ?, '[]', 'default', ?, 2)",
  );
  const link = `[x](inkleaf:note/${"9".repeat(24)})`;
  const targets = (n) =>
    Array.from({ length: n }, (_, i) => `[x](inkleaf:note/${i.toString(16).padStart(24, "0")})`).join("\n\n");
  const paragraph = "orchard ".repeat(270_000);
  const notes = [
    ["Long paragraph", `${link}\n\n${paragraph}`],
    ["Dense", `${link}\n\n${"a\n\n".repeat(660_000)}`],
    ["Many targets", targets(10_001)],
    // Within every limit, or without links.
    ["At the target limit", `${targets(10_000)}\n\n${targets(1)}`],
    ["No links", paragraph],
  ];
  notes.forEach(([title, body], i) => insert.run(String(i + 1).repeat(24), title, body, i));
  const page = await openApp(t);
  page.setDefaultTimeout(30000);
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await downloadArchive(page, () => dialog.getByRole("button", { name: "Export 5 notes" }).click());
  await dialog.getByRole("status").getByText("Exported 5 notes").waitFor();
  assert.deepEqual(await dialog.locator("[data-export-refused]").getByRole("listitem").allInnerTexts(), [
    "Long paragraph has links but a paragraph too long to check them",
    "Dense has links, but its text is too complex to check them",
  ]);
  // Counted from the text, where a code sample can hold the same address.
  const maybe = dialog.locator("[data-export-maybe-refused]");
  await maybe.getByText("1 note in this archive may be left out by an import").waitFor();
  assert.deepEqual(await maybe.getByRole("listitem").allInnerTexts(), ["Many targets may link to too many notes"]);
});

test("a long list of notes import refuses says how many more there are", async (t) => {
  reset();
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at) VALUES (?, ?, 'x', ?, 'default', ?, 2)",
  );
  const tags = JSON.stringify(["t".repeat(1024 * 1024)]);
  for (let i = 1; i <= 25; i++) insert.run(i.toString(16).padStart(24, "0"), `Note ${i}`, tags, i);
  const page = await openApp(t);
  page.setDefaultTimeout(30000);
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  await downloadArchive(page, () => dialog.getByRole("button", { name: "Export 25 notes" }).click());
  const refused = dialog.locator("[data-export-refused]");
  await refused.getByText("And 5 more notes.").waitFor();
  assert.equal(await refused.getByRole("listitem").count(), 20);
});

test("a Markdown export never damages the file it replaces, or says so", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Plan", markdown: "new text" });
  const page = await openApp(t);
  await page.locator("[data-note-row]").first().click();
  // Stand in for Tauri with files in memory. Errors use the plugin's wording.
  await page.evaluate(() => {
    const disk = (window.__disk = { files: {}, refuseTemp: false, failWrites: false, path: "" });
    const handles = new Map();
    const denied = (what, path) => `failed to ${what} at path: ${path} with error: Permission denied (os error 13)`;
    const full = "with error: No space left on device (os error 28)";
    const put = (path, bytes, mode) => (disk.files[path] = { ...disk.files[path], text: new TextDecoder().decode(bytes), ...(mode && { mode }) });
    const commands = {
      "plugin:dialog|save": () => disk.path,
      "plugin:fs|lstat": ({ path }) => {
        const file = disk.files[path];
        if (disk.failLstat) throw `failed to get metadata of path: ${path} with error: Input/output error (os error 5)`;
        if (!file) throw `failed to get metadata of path: ${path} with error: No such file or directory (os error 2)`;
        return { mtime: null, atime: null, birthtime: null, isFile: true, isSymlink: false, readonly: false, ...file, mode: 0o100000 | file.mode };
      },
      "plugin:fs|open": ({ path, options }) => {
        if (disk.refuseTemp) throw disk.refuseTemp;
        if (path.split("/").pop().length > 255) throw "File name too long (os error 63)";
        put(path, new Uint8Array(), options.mode ?? 0o644);
        handles.set(1, path);
        return 1;
      },
      "plugin:fs|write": ({ data }) => {
        if (disk.failWrites) throw `failed to write bytes to file ${full}`;
        put(handles.get(1), data);
        return [0, 0, 0, 0, 0, 0, 0, data.length];
      },
      "plugin:resources|close": () => null,
      "plugin:fs|stat": ({ path }) => ({ mtime: null, atime: null, birthtime: null, size: disk.files[path].text.length }),
      "plugin:fs|rename": ({ oldPath, newPath }) => {
        disk.files[newPath] = disk.files[oldPath];
        delete disk.files[oldPath];
      },
      "plugin:fs|remove": ({ path }) => void delete disk.files[path],
      "plugin:fs|write_text_file": (bytes, { headers }) => {
        const path = decodeURIComponent(headers.path);
        if (disk.files[path]?.readonly) throw denied("open file", path);
        if (JSON.parse(headers.options).createNew && disk.files[path]) throw "failed to open file: File exists (os error 17)";
        put(path, disk.failWrites ? new Uint8Array() : bytes);
        if (disk.failWrites) throw `failed to write bytes to file at path: ${path} ${full}`;
      },
    };
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 0,
      invoke: async (command, args, options) => {
        if (!commands[command]) throw `unexpected ${command}`;
        return commands[command](args, options);
      },
    };
  });
  const toast = page.getByText(/^Couldn’t (finish |safely )?(export|replace)/);
  const run = async (files, settings, expected) => {
    await page.evaluate(
      ([files, settings]) => Object.assign(window.__disk, { files, refuseTemp: false, failWrites: false, failLstat: false, path: "/h/a.md" }, settings),
      [files, settings],
    );
    await page.locator('button[title^="Export note"]').click();
    if (expected) await page.getByText(expected).waitFor();
    else await page.waitForFunction(() => Object.values(window.__disk.files).some((f) => f.text.includes("new text")) && !Object.keys(window.__disk.files).some((f) => f.includes("partial")));
    if (expected) {
      await page.getByTitle("Dismiss", { exact: true }).click();
      await toast.waitFor({ state: "detached" });
    }
    return page.evaluate(() => window.__disk.files);
  };
  const old = { text: "old text", mode: 0o600 };
  const safe = "Any existing file wasn’t changed.";
  const incomplete = "The file you chose may be incomplete.";
  // Replaced through a temporary file, keeping the file's permissions.
  let files = await run({ "/h/a.md": old }, {});
  assert.deepEqual([Object.keys(files), files["/h/a.md"].mode], [["/h/a.md"], 0o600]);
  assert.deepEqual(await run({ "/h/a.md": old }, { failWrites: true }, safe), { "/h/a.md": old });
  // An existing file is never opened for writing: not a link, a read-only
  // file, or one where the app can't write a temporary file beside it.
  const unsafe = "Couldn’t safely replace that file, so it wasn’t changed.";
  for (const [file, settings] of [
    [{ ...old, isSymlink: true, isFile: false }, {}],
    [{ ...old, readonly: true }, {}],
    [old, { refuseTemp: "forbidden path: x, maybe it is not allowed on the scope" }],
  ])
    assert.deepEqual(await run({ "/h/a.md": file }, { failWrites: true, ...settings }, unsafe), { "/h/a.md": file });
  // The folder refuses new files, or the file can't be examined.
  const denied = "failed to open file at path: x with error: Permission denied (os error 13)";
  assert.deepEqual(await run({ "/h/a.md": old }, { refuseTemp: denied, failWrites: true }, safe), { "/h/a.md": old });
  assert.deepEqual(await run({ "/h/a.md": old }, { failLstat: true }, safe), { "/h/a.md": old });
  // A new file outside the app's scope is written directly. A failure
  // part-way is reported as one, even if a folder's name reads like a
  // permission error.
  const odd = "/v/read-only drafts/a.md";
  const outside = { path: odd, refuseTemp: "forbidden path: x, maybe it is not allowed on the scope" };
  assert.match((await run({}, outside))[odd].text, /new text/);
  files = await run({}, { ...outside, failWrites: true }, incomplete);
  assert.equal(files[odd].text, "");
  const long = `/h/${"n".repeat(245)}.md`;
  assert.deepEqual(Object.keys(await run({}, { path: long })), [long]);
});
