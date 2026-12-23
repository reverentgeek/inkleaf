import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  api,
  clickEditorText,
  editInEditor,
  editorText,
  linkTo,
  openApp,
  selectNote,
  settle,
  startHarness,
} from "./links-helpers.mjs";

// Link actions must never overwrite another writer's text, change a link the
// author didn't choose, or freeze the editor.

let harness, notes;
before(async () => {
  harness = await startHarness();
  notes = api(harness.base);
});
after(() => harness?.close());

const attention = (page) =>
  page.getByTestId("links-panel").getByTestId("attention-item");
const byTitle = async (title) =>
  (await notes("/notes")).filter((n) => n.title === title);

test("a replayed create never saves over what another writer changed since", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Shared source",
    markdown: "Grow [[Damson]].",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Shared source");
  await attention(page).filter({ hasText: "Damson" }).waitFor();
  // The server commits the create, but every reply is lost.
  const path = `/api/notes/${source._id}/links/create`;
  let requests = 0;
  let online = false;
  await page.route("**" + path, async (route) => {
    if (online) return route.fallback();
    if (++requests === 1) await route.fetch({ url: harness.base + path });
    await route.abort("connectionreset");
  });
  await attention(page).getByRole("button", { name: "Create and link…" }).click();
  await page
    .getByRole("dialog", { name: "Link “Damson”" })
    .getByRole("button", { name: "Create and link" })
    .click();
  await page.getByText("The new note may have been created, but the reply was lost.").waitFor();

  // Another writer, such as a sync pull, then changes the title and body.
  const linked = await notes("/notes/" + source._id);
  const theirs = await notes("/notes/" + source._id, "PUT", {
    title: "Their title",
    markdown: "Their body.",
    expectedUpdatedAt: linked.updatedAt,
  });

  // The author keeps typing. The replay succeeds, and the save after it must
  // end in a conflict that keeps both versions.
  online = true;
  await editInEditor(page, -1, -1, " Mine.");
  await page.getByRole("button", { name: "Save as copy" }).waitFor();
  await settle(700);
  const saved = await notes("/notes/" + source._id);
  assert.deepEqual(
    [saved.title, saved.markdown, saved.updatedAt],
    ["Their title", "Their body.", theirs.updatedAt],
  );
  assert.match(await editorText(page), / Mine\.$/);
  assert.equal((await byTitle("Damson")).length, 1);
});

const QUINCE = "[[Quince]]";
const twice = `First ${QUINCE} here.\n\nSecond ${QUINCE} there.`;

/** Opens the picker for the second of two identical links. */
async function chooseSecond(page, title) {
  await selectNote(page, title);
  await attention(page).nth(1).waitFor();
  await attention(page).nth(1).getByRole("button", { name: "Choose existing…" }).click();
  const dialog = page.getByRole("dialog", { name: "Link “Quince”" });
  await dialog.getByRole("option", { selected: true }).waitFor();
  return dialog;
}

test("a repair changes the chosen link or nothing", async (t) => {
  const target = await notes("/notes", "POST", { title: "Quince", markdown: "x" });
  await notes("/notes", "POST", { title: "Twice", markdown: twice });
  const { page } = await openApp(t, harness);

  // Deleted while the picker is open: the other one stays unlinked.
  let dialog = await chooseSecond(page, "Twice");
  await editInEditor(page, twice.lastIndexOf(QUINCE), twice.lastIndexOf(QUINCE) + QUINCE.length, "It");
  const without = `First ${QUINCE} here.\n\nSecond It there.`;
  await page.keyboard.press("Enter");
  await page.getByText("That link changed, so nothing was updated. Select it again.").waitFor();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await editorText(page), without);

  // Moved by an identical link typed right before it: still the chosen one.
  await editInEditor(page, 0, -1, twice);
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=attention-item]").length === 2);
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(600);
  dialog = await chooseSecond(page, "Twice");
  const at = twice.lastIndexOf(QUINCE);
  await editInEditor(page, at, at, QUINCE + " ");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal(
    await editorText(page),
    `First ${QUINCE} here.\n\nSecond ${QUINCE} ${linkTo("Quince", target._id)} there.`,
  );

  // Turned into code while the picker is open: no longer a link.
  await editInEditor(page, 0, -1, twice);
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=attention-item]").length === 2);
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(600);
  dialog = await chooseSecond(page, "Twice");
  await editInEditor(page, at - 1, at - 1, "\n\n```\n");
  const fenced = await editorText(page);
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await editorText(page), fenced);
});

test("a create leaves the other link alone when the chosen one is deleted", async (t) => {
  const body = twice.replaceAll("Quince", "Bullace");
  const chosen = "[[Bullace]]";
  const source = await notes("/notes", "POST", { title: "Create twice", markdown: body });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Create twice");
  await attention(page).nth(1).waitFor();
  const path = `/api/notes/${source._id}/links/create`;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route("**" + path, async (route) => {
    const response = await route.fetch({ url: harness.base + path });
    await held;
    await route.fulfill({ response });
  });
  await attention(page).nth(1).getByRole("button", { name: "Create and link…" }).click();
  const dialog = page.getByRole("dialog", { name: "Link “Bullace”" });
  await dialog.getByRole("button", { name: "Create and link" }).click();
  await dialog.getByRole("button", { name: "Creating…" }).waitFor();
  const at = body.lastIndexOf(chosen);
  await editInEditor(page, at, at + chosen.length, "It");
  release();
  await dialog.waitFor({ state: "detached" });
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(700);
  const expected = `First ${chosen} here.\n\nSecond It there.`;
  assert.equal(await editorText(page), expected);
  assert.equal((await notes("/notes/" + source._id)).markdown, expected);
});

test("clicking a link never freezes a note that is slow to parse", async (t) => {
  const target = await notes("/notes", "POST", { title: "Slow target", markdown: "x" });
  // The parser needs about 10 s for this text.
  await notes("/notes", "POST", {
    title: "Slow source",
    markdown: `Go ${linkTo("Slow target", target._id)} or [[Slow target]].\n\n${"*a_ ".repeat(15_000)}`,
  });
  const { page, mod } = await openApp(t, harness);
  await selectNote(page, "Slow source");
  await page.evaluate(() => {
    window.__longest = 0;
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      window.__longest = Math.max(window.__longest, now - last);
      last = now;
    }, 20);
  });
  // An unlinked title opens the picker. Choosing a note binds that link.
  await clickEditorText(page, "[[Slow target]]", mod);
  const dialog = page.getByRole("dialog", { name: "Link “Slow target”" });
  await dialog.getByRole("option", { selected: true }).waitFor();
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal((await editorText(page)).split("\n")[0].split("inkleaf:note/").length, 3);
  // A link opens its note.
  await clickEditorText(page, "[Slow target]", mod);
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Slow target",
  );
  const longest = await page.evaluate(() => window.__longest);
  t.diagnostic(`longest pause ${Math.round(longest)} ms`);
  assert.ok(longest < 1500, `the page froze for ${Math.round(longest)} ms`);
});
