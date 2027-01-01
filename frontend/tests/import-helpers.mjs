// The server, browser and helpers shared by the library import tests. Each test
// file runs in its own process, with its own store.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { fulfillApi } from "./atlas-status.mjs";
import { strToU8, zipSync } from "fflate";
import { chooseAction } from "./menu.mjs";

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});

export const { app } = await import("../../backend/dist/app.js");

export const { getSqlite } = await import("../../backend/dist/db/sqlite.js");

export const { activeImportJobs, importSettings, stagedImportRows } = await import(
  "../../backend/dist/services/library-import.service.js"
);

export let browser, server, base;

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

export async function api(path, method = "GET", data) {
  const response = await fetch(base + "/api" + path, {
    method,
    body: data === undefined ? undefined : JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });
  assert.ok(response.ok, `${method} ${path} ${response.status}`);
  return response.status === 204 ? null : response.json();
}

export async function openApp(t, { timeout = 10000, init } = {}) {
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
      return fulfillApi(route, response);
    }
    if (url.pathname !== "/" && !url.pathname.startsWith("/assets/")) return route.abort();
    const file = url.pathname === "/" ? "/index.html" : url.pathname;
    return route.fulfill({ path: fileURLToPath(new URL("../dist" + file, import.meta.url)) });
  });
  await page.goto("http://localhost:5173/");
  await page.getByRole("button", { name: "More actions" }).waitFor();
  return page;
}

export function reset() {
  getSqlite().exec("DELETE FROM notes; DELETE FROM library_import_receipts;");
}

export const rows = () =>
  getSqlite().prepare("SELECT * FROM notes ORDER BY created_at, id").all();

export const row = (id) => getSqlite().prepare("SELECT * FROM notes WHERE id = ?").get(id);

export const link = (label, id) => `[${label}](inkleaf:note/${id})`;

export async function exportArchive(page, includeTrash = false) {
  await chooseAction(page, "Export library…");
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

export async function chooseArchive(page, bytes, name = "library.zip") {
  await chooseAction(page, "Import library…");
  const dialog = page.getByRole("dialog", { name: "Import library" });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  await chooser.setFiles({ name, mimeType: "application/zip", buffer: Buffer.from(bytes) });
  return dialog;
}

/** How many notes each part of the review lists. A part that is absent holds none. */
export async function counts(dialog) {
  await dialog.locator("[data-import-summary]").waitFor();
  return dialog.evaluate((el) => {
    const count = (part, text) => {
      const found = el.querySelector(`[data-import-${part}] ${text}`);
      if (!found) return 0;
      return Number(found.textContent.match(/[\d,]+/)[0].replace(/,/g, ""));
    };
    return {
      New: count("new", "button"),
      "Already in this library, unchanged": count("exact", "button"),
      "Changed here or in the archive": count("divergent", "button"),
      "Same title as a different note here": count("same-title", "p"),
      "Notes with links to notes not imported": count("unresolved", "p"),
      "Can’t be imported": count("rejected", "p"),
    };
  });
}

export async function linkedLibrary() {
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

export async function waitFor(check, timeout = 60000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function zip(files) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v])));
}

export async function chooseAnother(page, dialog, bytes) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  await chooser.setFiles({ name: "other.zip", mimeType: "application/zip", buffer: Buffer.from(bytes) });
}

// Replaces workers with ones that answer a link scan only when released.
export const holdWorkers = () => {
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

// Holds the read of every picked file until the test releases it by name.
export const holdFiles = () => {
  const read = File.prototype.arrayBuffer;
  window.__files = {};
  File.prototype.arrayBuffer = function () {
    return new Promise((resolve) => {
      window.__files[this.name] = () => resolve(read.call(this));
    });
  };
};

/** Click Choose archive… and return the native chooser without answering it. */

export async function openChooser(page, dialog) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  return chooser;
}

export const asFile = (name, bytes) => ({ name, mimeType: "application/zip", buffer: Buffer.from(bytes) });

/** Two archives: "Slow" with one note and "Quick" with two. */

export async function twoArchives(page) {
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

export const hex = (n) => n.toString(16).padStart(24, "0");

export function insertNotes(notes) {
  const insert = getSqlite().prepare(
    "INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at) VALUES (?, ?, ?, '[]', 'default', ?, 2, ?, ?)",
  );
  getSqlite().exec("BEGIN");
  for (const [n, title, markdown = title, trashed = false] of notes)
    insert.run(hex(n), title, markdown, n, trashed ? 1 : 0, trashed ? 2 : null);
  getSqlite().exec("COMMIT");
}
/** Export the notes, then leave an empty library behind. */

export async function archiveOf(page, notes, includeTrash = false) {
  reset();
  insertNotes(notes);
  await page.reload();
  const archive = await exportArchive(page, includeTrash);
  reset();
  await page.reload();
  return archive;
}
/** Confirm the open review and close the dialog. */

export async function finishImport(dialog, text) {
  await dialog.locator("[data-import-confirm]").click();
  await dialog.locator("[data-import-done]").getByText(text).waitFor();
  await dialog.getByRole("button", { name: "Done" }).click();
}

/** Opens one line of the review. "facts" holds the things to know. */
export async function openList(dialog, name) {
  const line = dialog.locator(`[data-import-${name}] button[aria-expanded]`);
  if ((await line.getAttribute("aria-expanded")) === "false") await line.click();
}

/** Sets one choice for every note of a kind, such as "new notes". */
export const chooseAll = (dialog, kind, choice) =>
  dialog.getByLabel(`Choice for all ${kind}`).selectOption(choice);

export const selection = (dialog) => dialog.locator("[data-import-selection]").innerText();

export const titles = () => rows().filter((r) => !r.purge_pending).map((r) => r.title).sort();
