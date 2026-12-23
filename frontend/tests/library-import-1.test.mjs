import { after, test } from "node:test";
import assert from "node:assert/strict";
import { strToU8 } from "fflate";
import {
  getSqlite,
  activeImportJobs,
  stagedImportRows,
  server,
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
  zip,
  chooseAnother,
  holdFiles,
  openChooser,
  asFile,
  twoArchives,
  hex,
  insertNotes,
  archiveOf,
  finishImport,
  openList,
  selection,
  titles,
} from "./import-helpers.mjs";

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
