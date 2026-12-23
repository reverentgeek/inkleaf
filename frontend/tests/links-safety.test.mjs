import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  api,
  clickEditorText,
  editInEditor,
  editorText,
  indexed,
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
// Slow notes from one test must not hold up the next.
beforeEach(() => indexed());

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
  // The parser needs several seconds for this text.
  await notes("/notes", "POST", {
    title: "Slow source",
    markdown: `Go ${linkTo("Slow target", target._id)} or [[Slow target]].\n\n${"*a_ ".repeat(10_000)}`,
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
  // The edit waits for the full scan, in the background.
  await dialog.waitFor({ state: "detached", timeout: 40_000 });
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

/** Puts the line holding `text` in view. */
const showText = (page, text) =>
  page.evaluate((needle) => {
    const view = document.querySelector(".cm-content").cmTile.root.view;
    const anchor = view.state.doc.toString().indexOf(needle);
    view.dispatch({ selection: { anchor }, scrollIntoView: true });
  }, text);

const waitForText = (page, text) =>
  page.waitForFunction(
    (expected) =>
      document.querySelector(".cm-content").cmTile.root.view.state.doc.toString() === expected,
    text,
  );

/** Creates from the first link while every reply is lost, then reopens the note. */
async function loseCreateAndReopen(page, source, title) {
  const path = `/api/notes/${source._id}/links/create`;
  let online = false;
  let requests = 0;
  await page.route("**" + path, async (route) => {
    if (online) return route.fallback();
    if (++requests === 1) await route.fetch({ url: harness.base + path });
    await route.abort("connectionreset");
  });
  await attention(page).first().getByRole("button", { name: "Create and link…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Create and link" }).click();
  await page.getByText("the reply was lost.").waitFor();
  await selectNote(page, "Elsewhere");
  await selectNote(page, title);
  online = true;
}

test("a lost create still finds its link after the note is reopened", async (t) => {
  await notes("/notes", "POST", { title: "Elsewhere", markdown: "x" });
  const source = await notes("/notes", "POST", {
    title: "Reopened",
    markdown: "Top line.\n\nGrow [[Medlar]].\n\nEnd line.",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Reopened");
  await loseCreateAndReopen(page, source, "Reopened");
  await editInEditor(page, 0, 0, "A ");
  await editInEditor(page, -1, -1, " Z");
  await page.waitForFunction(() =>
    document.querySelector(".cm-content").cmTile.root.view.state.doc.toString().includes("inkleaf:note/"),
  );
  await settle(1200);
  const [created] = await byTitle("Medlar");
  assert.equal(
    (await notes("/notes/" + source._id)).markdown,
    `A Top line.\n\nGrow ${linkTo("Medlar", created._id)}.\n\nEnd line. Z`,
  );
});

test("a lost create never links another occurrence after the note is reopened", async (t) => {
  await notes("/notes", "POST", { title: "Elsewhere", markdown: "x" });
  const source = await notes("/notes", "POST", {
    title: "Reopened list",
    markdown: "- [[Sloe]] x\n- [[Sloe]] y",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Reopened list");
  await loseCreateAndReopen(page, source, "Reopened list");
  await editInEditor(page, 0, 13, "");
  await editInEditor(page, -1, -1, " z");
  await page.getByText("The new note was created but isn’t linked, because the link changed meanwhile.").waitFor();
  await settle(1200);
  assert.equal((await notes("/notes/" + source._id)).markdown, "- [[Sloe]] y z");
});

test("a repair never lands on another link after a sync replaces the text", async (t) => {
  await notes("/notes", "POST", { title: "Kiwi", markdown: "x" });
  const body = "- [[Kiwi]]\n- [[Kiwi]]\n";
  const source = await notes("/notes", "POST", { title: "Synced", markdown: body });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Synced");
  await attention(page).nth(1).waitFor();
  await attention(page).first().getByRole("button", { name: "Choose existing…" }).click();
  const dialog = page.getByRole("dialog", { name: "Link “Kiwi”" });
  await dialog.getByRole("option", { selected: true }).waitFor();
  await notes("/notes/" + source._id, "PUT", {
    markdown: "- [[Kiwi]]\n",
    expectedUpdatedAt: source.updatedAt,
  });
  // The picker covers the header, so press its button without the mouse.
  await page.route(
    "**/api/sync/now",
    (route) => route.fulfill({ json: { online: false, revision: 90_001 } }),
    { times: 1 },
  );
  await page.evaluate(() => document.querySelector('header button[title*="click to sync now"]').click());
  await waitForText(page, "- [[Kiwi]]\n");
  await dialog.getByRole("option", { selected: true }).click();
  await page.getByText("That link changed, so nothing was updated. Select it again.").waitFor();
  assert.equal(await editorText(page), "- [[Kiwi]]\n");
});

test("creating a link in a note with Windows line endings adds no lines", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Windows note",
    markdown: "One [[Fig]].\r\nTwo.\r\nThree.",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Windows note");
  await attention(page).first().getByRole("button", { name: "Create and link…" }).click();
  const dialog = page.getByRole("dialog", { name: "Link “Fig”" });
  await dialog.getByRole("button", { name: "Create and link" }).click();
  await dialog.waitFor({ state: "detached" });
  const [created] = await byTitle("Fig");
  const linked = `One ${linkTo("Fig", created._id)}.\nTwo.\nThree.`;
  await waitForText(page, linked);
  await editInEditor(page, -1, -1, "!");
  await settle(1200);
  assert.equal(
    (await notes("/notes/" + source._id)).markdown.replaceAll("\r\n", "\n"),
    linked + "!",
  );
});

test("a click finds a link after a long code block, and never one inside it", async (t) => {
  await notes("/notes", "POST", { title: "Lime", markdown: "x" });
  const code = "code line here\n".repeat(200);
  await notes("/notes", "POST", {
    title: "Long code",
    markdown: `\`\`\`\n${code}inside [[Lime]] code\n${code}\`\`\`\n\nAfter [[Lime]] now.\n\n${"Plain words here.\n".repeat(400)}`,
  });
  // Too slow to parse in full before the picker opens.
  const slow = `\`\`\`\n${code}inside [[Lime]] code\n${code}\`\`\`\n\n${"*a_ ".repeat(10_000)}`;
  await notes("/notes", "POST", { title: "Slow code", markdown: slow });
  const { page, mod } = await openApp(t, harness);
  const dialog = page.getByRole("dialog", { name: "Link “Lime”" });
  await selectNote(page, "Long code");
  await showText(page, "After [[Lime]]");
  await settle(300);
  await clickEditorText(page, "[[Lime]]", mod);
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await showText(page, "inside [[Lime]]");
  await settle(300);
  await clickEditorText(page, "[[Lime]]", mod);
  await settle(1500);
  assert.equal(await dialog.count(), 0);

  await selectNote(page, "Slow code");
  await showText(page, "inside [[Lime]]");
  await settle(300);
  await clickEditorText(page, "[[Lime]]", mod);
  if (await dialog.waitFor({ timeout: 4000 }).then(() => true, () => false)) {
    await dialog.getByRole("option", { selected: true }).waitFor();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached", timeout: 40_000 });
  }
  assert.equal(await editorText(page), slow);
});

test("Escape cancels a repair that is still being checked", async (t) => {
  await notes("/notes", "POST", { title: "Olive", markdown: "x" });
  const body = `Go [[Olive]].\n\n${"*a_ ".repeat(10_000)}`;
  await notes("/notes", "POST", { title: "Slow repair", markdown: body });
  const { page, mod } = await openApp(t, harness);
  await selectNote(page, "Slow repair");
  await clickEditorText(page, "[[Olive]]", mod);
  const dialog = page.getByRole("dialog", { name: "Link “Olive”" });
  await dialog.getByRole("option", { selected: true }).waitFor();
  await editInEditor(page, 0, 0, "Please ");
  await page.keyboard.press("Enter");
  await dialog.getByText("Checking the link…").waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await settle(8000);
  assert.equal(await editorText(page), "Please " + body);
});

test("a click finds links that the text around it can't show", async (t) => {
  const target = await notes("/notes", "POST", { title: "Yew", markdown: "x" });
  const plain = "Plain words here.\n".repeat(700);
  // Code spans before the link, cut at different places.
  for (const shift of [0, 3, 6, 9, 12, 15, 18])
    await notes("/notes", "POST", {
      title: `Spans ${shift}`,
      markdown: `${" run \`some code\` now".repeat(150)}${"z".repeat(shift)} \`a\` QQ [[Yew]] end \`b\` tail.\n\n${plain}`,
    });
  // A label on two lines, after a long code block.
  await notes("/notes", "POST", {
    title: "Wrapped",
    markdown: `\`\`\`\n${"code line here\n".repeat(200)}\`\`\`\n\nSee ${linkTo("the yew\ntree page", target._id)} now.\n\nA (plain [word] here) too.\n\n${plain}`,
  });
  const { page, mod } = await openApp(t, harness);
  const dialog = page.getByRole("dialog", { name: "Link “Yew”" });
  for (const shift of [0, 3, 6, 9, 12, 15, 18]) {
    await selectNote(page, `Spans ${shift}`);
    await showText(page, "QQ [[Yew]]");
    await settle(300);
    await clickEditorText(page, "[[Yew]]", mod);
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }
  await selectNote(page, "Wrapped");
  await showText(page, "plain [word]");
  await settle(300);
  // Brackets that aren't a link still get a second cursor.
  await clickEditorText(page, "[word]", mod);
  await page.waitForFunction(
    () => document.querySelector(".cm-content").cmTile.root.view.state.selection.ranges.length === 2,
  );
  await clickEditorText(page, "tree page", mod);
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Yew",
  );
});
