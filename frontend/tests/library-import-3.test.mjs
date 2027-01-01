import { chooseAction } from "./menu.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { strToU8 } from "fflate";
import {
  getSqlite,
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
  zip,
  chooseAnother,
  holdFiles,
  openChooser,
  asFile,
  twoArchives,
  hex,
  archiveOf,
  finishImport,
  chooseAll,
  openList,
  selection,
  titles,
} from "./import-helpers.mjs";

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
  await openList(dialog, "facts");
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
  await chooseAction(page, "Import library…");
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

test("a reused note stays flagged on every later import that maps its target elsewhere", async (t) => {
  const page = await openApp(t);
  const archive = await archiveOf(page, [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]]);
  await finishImport(await chooseArchive(page, archive), "Imported 2 notes.");
  let dialog = await chooseArchive(page, archive);
  await openList(dialog, "exact");
  await dialog.getByLabel("Choice for Target").selectOption("import");
  await dialog.locator("[data-import-reuse-warnings]").getByText("Source").waitFor();
  await finishImport(dialog, "Imported 1 note, reused 1 existing note.");
  // Both are reused now, and Source still links to the first Target.
  dialog = await chooseArchive(page, archive);
  await dialog.locator("[data-import-summary]").waitFor();
  assert.equal((await counts(dialog))["Already in this library, unchanged"], 2);
  await dialog.locator("[data-import-reuse-warnings]").getByText("Source").waitFor();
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
  assert.deepEqual(await choice.locator("option").allInnerTexts(), ["Reuse", "Import as copy", "Skip"]);
  await finishImport(dialog, "No new notes imported, reused 1 existing note.");
  assert.equal(rows().length, 2);
});

test("choices survive a stale preview only while they still mean the same", async (t) => {
  const page = await openApp(t);
  const keep = await archiveOf(page, [[1, "Arrives"], [4, "Skipped"]]);
  const archive = await archiveOf(page, [[1, "Arrives"], [2, "Left out"], [3, "Wanted"], [4, "Skipped"]]);
  const dialog = await chooseArchive(page, archive);
  await openList(dialog, "new");
  await dialog.getByLabel("Choice for Left out").selectOption("skip");
  await chooseAll(dialog, "new notes", "import");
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
  await finishImport(dialog, "Imported 1 note, reused 1 existing note.");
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
    await dialog.locator("[data-import-summary]").waitFor();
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

test("a repair promised in the preview is withdrawn if the ID is taken before confirming", async (t) => {
  const page = await openApp(t);
  const both = [[1, "Source", `To ${link("T", hex(2))}\n`], [2, "Target"]];
  const archive = await archiveOf(page, both);
  const source = await archiveOf(page, both.slice(0, 1));
  await finishImport(await chooseArchive(page, source), "Imported 1 note.");
  const [, placeholder] = rows()[0].markdown.match(/inkleaf:note\/([0-9a-f]{24})/);
  const dialog = await chooseArchive(page, archive);
  const fills = dialog.locator("[data-import-fills]");
  await openList(dialog, "facts");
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
  await dialog.locator("[data-import-done]").getByText("Imported 1 note, reused 1 existing note.").waitFor();
  assert.equal(row(placeholder), undefined);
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
