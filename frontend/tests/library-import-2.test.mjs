import { chooseAction } from "./menu.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { NOTE_REQUEST_CONTENT_TYPE } from "@inkleaf/library-archive";
import { largeNoteFixtures } from "@inkleaf/library-archive/fixtures";
import {
  getSqlite,
  activeImportJobs,
  importSettings,
  stagedImportRows,
  server,
  base,
  api,
  openApp,
  reset,
  rows,
  row,
  link,
  exportArchive,
  chooseArchive,
  counts,
  linkedLibrary,
  waitFor,
  chooseAnother,
  holdWorkers,
  hex,
  insertNotes,
  archiveOf,
  finishImport,
  chooseAll,
  openList,
  selection,
  titles,
} from "./import-helpers.mjs";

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
  await dialog.getByRole("button", { name: "Choose for 1 note" }).waitFor();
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
  await chooseAll(dialog, "changed notes", "import");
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
  await page.getByRole("button", { name: "More actions" }).waitFor();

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
  await openList(dialog, "exact");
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
  await openList(dialog, "facts");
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

test("dismissing the picker returns to the start", async (t) => {
  const page = await openApp(t, {
    init: () => {
      HTMLInputElement.prototype.click = function () {
        window.__picker = this;
      };
    },
  });
  await chooseAction(page, "Import library…");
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
  await dialog.locator("[data-import-summary]").waitFor();
  const timers = await page.evaluate(() => window.__timers);
  assert.ok(timers >= 20, `${timers} timers: the page must still paint and handle Cancel`);
  assert.ok(timers < 450, `${timers} timers for 900 notes`);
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

test("importing a permanently deleted note again doesn't claim to repair its old links", async (t) => {
  const page = await openApp(t);
  const source = await archiveOf(page, [[1, "Source", `To ${link("T", hex(2))}\n`]]);
  const target = await archiveOf(page, [[2, "Target"]]);
  const both = await archiveOf(page, [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]]);
  await finishImport(await chooseArchive(page, source), "Imported 1 note.");
  let dialog = await chooseArchive(page, target);
  await openList(dialog, "facts");
  await dialog.locator("[data-import-fills]").waitFor();
  await finishImport(dialog, "Imported 1 note.");
  const deleted = rows().find((r) => r.title === "Target").id;
  await api(`/notes/${deleted}`, "DELETE");
  await api(`/notes/${deleted}/permanent`, "DELETE");
  getSqlite().prepare("DELETE FROM notes WHERE id = ?").run(deleted);

  dialog = await chooseArchive(page, both);
  await dialog.locator("[data-import-summary]").waitFor();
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
  await finishImport(dialog, "Imported 1 note, reused 1 existing note.");
  assert.notEqual(rows().find((r) => r.title === "Target").id, deleted);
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
  await openList(dialog, "facts");
  await dialog.locator("[data-import-unresolved]").getByText("1 note links to notes that won’t be imported").waitFor();
  // Trash joins the same list once it's ticked.
  await dialog.getByRole("checkbox", { name: "Import 1 note from Trash" }).check();
  await dialog.getByLabel("Choice for Binned").waitFor();
  assert.equal(await selection(dialog), "Importing 3 notes (1 in Trash) and leaving out 1.");
  await chooseAll(dialog, "new notes", "skip");
  assert.equal(await selection(dialog), "Every note is left out.");
  assert.equal(await confirm.isDisabled(), true);
  assert.equal(await confirm.innerText(), "Nothing to import");
  assert.equal((await counts(dialog))["Notes with links to notes not imported"], 0);
  await dialog.getByLabel("Choice for Source").selectOption("import");
  await dialog.getByLabel("Choice for Binned").selectOption("import");
  await finishImport(dialog, "Imported 2 notes (1 in Trash).");
  assert.deepEqual(titles(), ["Binned", "Source"]);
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
  assert.match(await summary.innerText(), /holds 2 notes, 1 of them in Trash\.$/);
  // The only note in Trash can't be imported, so there's nothing to include.
  assert.equal(await dialog.getByRole("checkbox").count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  getSqlite().prepare("UPDATE notes SET deleted = 0, deleted_at = NULL WHERE id = ?").run(hex(1));
  await page.reload();
  archive = await exportArchive(page);
  dialog = await chooseArchive(page, archive);
  assert.match(await summary.innerText(), /holds 2 notes\.$/);
});

test("only new notes being imported are listed as sharing a title", async (t) => {
  const page = await openApp(t);
  const archive = await archiveOf(page, [[1, "One"], [2, "Two"]]);
  insertNotes([[11, "One", "other"], [12, "Two", "other"]]);
  const dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  await openList(dialog, "facts");
  await dialog.locator("[data-import-same-title]").getByText("2 new notes share").waitFor();
  await dialog.getByLabel("Choice for One").selectOption("skip");
  assert.deepEqual(await dialog.locator("[data-import-same-title]").getByRole("listitem").allInnerTexts(), ["Two"]);
  await dialog.getByLabel("Choice for Two").selectOption("skip");
  await dialog.locator("[data-import-same-title]").waitFor({ state: "detached" });
});

test("one choice covers a kind of note, and a line says when its notes differ", async (t) => {
  const page = await openApp(t);
  const archive = await archiveOf(page, [[1, "One"], [2, "Two"], [3, "Three"]]);
  const dialog = await chooseArchive(page, archive);
  const line = dialog.locator("[data-import-new] button[aria-expanded]");
  const all = dialog.getByLabel("Choice for all new notes");
  assert.equal(await line.innerText(), "3 new notes");
  assert.equal(await all.inputValue(), "import");
  assert.equal(await dialog.getByLabel("Choice for Two").isVisible(), false);
  await openList(dialog, "new");
  await dialog.getByLabel("Choice for Two").selectOption("skip");
  assert.match(await line.innerText(), /3 new notes\s+2 to import, 1 left out/);
  assert.equal(await all.locator("option:checked").innerText(), "Mixed");
  await all.selectOption("skip");
  assert.equal(await dialog.getByLabel("Choice for One").inputValue(), "skip");
  assert.equal(await line.innerText(), "3 new notes");
  await dialog.getByRole("button", { name: "Nothing to import" }).waitFor();
});
