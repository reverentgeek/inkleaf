import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  api,
  chooseCompletion,
  clickEditorText,
  settledCompletions,
  editInEditor,
  editorText,
  linkTo,
  openApp,
  opened,
  pullRemote,
  selectNote,
  settle,
  startHarness,
} from "./links-helpers.mjs";

// The `[[` picker, preview link actions and editor modifier-click, driven
// through the production bundle with an offline backend.

let harness, notes;
before(async () => {
  harness = await startHarness();
  notes = api(harness.base);
});
after(() => harness?.close());

const completion = (page) => page.locator(".cm-tooltip-autocomplete");

test("the [[ picker binds a chosen duplicate in one undoable step", async (t) => {
  const apples = await notes("/notes", "POST", {
    title: "Orchard",
    markdown: "Apple rows by the gate",
    tags: ["garden"],
  });
  const pears = await notes("/notes", "POST", {
    title: "orchard",
    markdown: "# orchard\n\nOld pear grove",
    tags: ["archive"],
  });
  const host = await notes("/notes", "POST", { title: "Picker host", markdown: "" });
  const { page, mod } = await openApp(t, harness);
  const puts = [];
  page.on("request", (r) => {
    if (r.method() === "PUT") puts.push(r.url());
  });
  await selectNote(page, "Picker host");
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.type("See [[orch");
  const listed = await settledCompletions(page, ["Apple rows", "Old pear", "Create “orch”"]);
  assert.equal(listed.length, 3);
  // Duplicate titles show what tells them apart: excerpt and tags.
  const extras = await completion(page)
    .locator(".cm-note-candidate-extra")
    .allInnerTexts();
  assert.deepEqual(extras.sort(), ["Apple rows by the gate · garden", "Old pear grove · archive"]);
  assert.match(listed[2], /Create “orch”/);

  // Escape cancels: the typed text stays and nothing is bound.
  await page.keyboard.press("Escape");
  await completion(page).waitFor({ state: "detached" });
  assert.equal(await editorText(page), "See [[orch]]");

  // Reopen by typing, then choose the second (older) Orchard by keyboard.
  await page.keyboard.press("Backspace");
  await page.keyboard.type("h");
  const reopened = await settledCompletions(page, ["Apple rows", "Old pear", "Create “orch”"]);
  const chosen = reopened[1].includes("Old pear") ? pears : apples;
  await chooseCompletion(page, chosen === pears ? "Old pear" : "Apple rows");
  assert.equal(await editorText(page), `See ${linkTo(chosen.title, chosen._id)}`);
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(600);
  assert.equal(
    (await notes("/notes/" + host._id)).markdown,
    `See ${linkTo(chosen.title, chosen._id)}`,
  );

  // One undo restores exactly what was typed.
  await page.keyboard.press(mod + "+z");
  assert.equal(await editorText(page), "See [[orch]]");
  await page.keyboard.press(mod + "+Shift+z");
  assert.equal(await editorText(page), `See ${linkTo(chosen.title, chosen._id)}`);
  assert.ok(puts.length >= 1);
});

test("no picker inside code, escapes or embeds, and suggestions never edit", async (t) => {
  await notes("/notes", "POST", { title: "Planting log", markdown: "Seeds" });
  const quiet = await notes("/notes", "POST", {
    title: "Quiet host",
    markdown: "Unique [[Planting log]] stays unbound.",
  });
  const { page } = await openApp(t, harness);
  const writes = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/") && r.method() !== "GET") writes.push(r.method() + " " + r.url());
  });
  await selectNote(page, "Quiet host");
  // Opening, previewing and listing suggestions never binds plain text.
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.locator("[data-pane=preview] [data-note-link=unbound]").waitFor();
  await page.getByTestId("links-panel").getByText("Not linked").waitFor();
  await settle(1500);
  assert.deepEqual(writes, []);
  assert.equal((await notes("/notes/" + quiet._id)).markdown, quiet.markdown);

  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  for (const literal of ["\\[[Pla", "![[Pla", "`[[Pla`", "```\n[[Pla\n```"]) {
    // Type the last letter inside each construct.
    await page.evaluate((text) => {
      const view = document.querySelector(".cm-content").cmTile.root.view;
      const end = view.state.doc.length;
      view.dispatch({
        changes: { from: end, insert: "\n\n" + text },
        selection: { anchor: end + 2 + text.indexOf("Pl") + 2 },
      });
    }, literal.replace(/Pla/, "Pl"));
    await page.keyboard.type("a");
    await settle(300);
    assert.equal(await completion(page).count(), 0, literal);
    assert.ok((await editorText(page)).endsWith(literal), literal);
  }
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("\n\n[[Pla");
  await settledCompletions(page, ["Planting log"]);
  await page.keyboard.press("Escape");
});

test("preview follows bound links by ID after a rename and never opens internal URLs", async (t) => {
  const target = await notes("/notes", "POST", {
    title: "Rename me",
    markdown: "Destination body",
  });
  const markdown = [
    `Go to ${linkTo("Rename me", target._id)} now.`,
    "",
    "Brackets: [[www.example.com]] and [[bob@example.com]] and [[https://example.com/x]].",
    "",
    "Outside: https://example.org/plain and www.example.net and bob@example.com.",
    "",
    `Broken: [bad](inkleaf:note/123) and gone ${linkTo("Gone", "0123456789abcdef01234567")}.`,
  ].join("\n");
  const source = await notes("/notes", "POST", { title: "Preview source", markdown });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Preview source");
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.locator("[data-pane=preview]");
  const bound = preview.getByRole("link", { name: "Rename me" });
  await bound.waitFor();
  assert.equal(await bound.getAttribute("title"), "Opens “Rename me”");

  // Another device renames the destination. The ID still opens it, the
  // authored label stays, and the current title is exposed.
  await notes("/notes/" + target._id, "PUT", { title: "Renamed elsewhere" });
  await pullRemote(page);
  await page.waitForFunction(
    () =>
      document
        .querySelector("[data-pane=preview] [data-note-link=bound]")
        ?.getAttribute("title") === "Opens “Renamed elsewhere”",
  );
  assert.equal(await bound.innerText(), "Rename me");
  await bound.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Renamed elsewhere",
  );
  await selectNote(page, "Preview source");

  // URLs and emails inside brackets open the picker, never a browser.
  for (const label of ["www.example.com", "bob@example.com", "https://example.com/x"]) {
    await preview.locator("[data-note-link=unbound]", { hasText: label }).click();
    const dialog = page.getByRole("dialog", { name: `Link “${label}”` });
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }
  const bracketLine = preview.locator("p", { hasText: "Brackets:" });
  assert.equal(await bracketLine.locator("a").count(), 0);
  // Broken and missing links offer repair.
  await preview.locator("[data-note-link=malformed]", { hasText: "bad" }).click();
  await page.getByRole("dialog", { name: "Repair link" }).getByText("broken").waitFor();
  await page.keyboard.press("Escape");
  await preview.locator("[data-note-link=missing]", { hasText: "Gone" }).click();
  await page.getByRole("dialog", { name: "Repair link" }).getByText(/missing/).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await opened(page), []);

  // Plain URLs and emails outside brackets keep normal external handling.
  await preview.getByRole("link", { name: "https://example.org/plain" }).click();
  await preview.getByRole("link", { name: "www.example.net" }).click();
  await preview.getByRole("link", { name: "bob@example.com" }).click();
  assert.deepEqual(await opened(page), [
    "https://example.org/plain",
    "http://www.example.net",
    "mailto:bob@example.com",
  ]);
  assert.equal((await notes("/notes/" + source._id)).markdown, markdown);
});

test("Split and editor modifier-click follow the same ranges", async (t) => {
  const target = await notes("/notes", "POST", { title: "Click target", markdown: "Here" });
  const markdown = [
    `Link ${linkTo("Click target", target._id)} and [[www.example.com]].`,
    "Plain https://example.org/editor end.",
    "Unbound [[https://example.com/inside]] end.",
  ].join("\n");
  await notes("/notes", "POST", { title: "Click source", markdown });
  const { page, mod } = await openApp(t, harness);
  await selectNote(page, "Click source");

  // Editor: brackets win over the URL pattern.
  await clickEditorText(page, "https://example.com/inside", mod);
  const dialog = page.getByRole("dialog", { name: "Link “https://example.com/inside”" });
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await clickEditorText(page, "www.example.com", mod);
  await page.getByRole("dialog", { name: "Link “www.example.com”" }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await opened(page), []);
  await clickEditorText(page, "https://example.org/editor", mod);
  assert.deepEqual(await opened(page), ["https://example.org/editor"]);
  // A plain click only moves the cursor.
  await clickEditorText(page, "Click target");
  assert.equal(await page.getByRole("dialog").count(), 0);
  await clickEditorText(page, "Click target", mod);
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Click target",
  );

  // Split preview: the same token opens the picker.
  await selectNote(page, "Click source");
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page
    .locator("[data-pane=preview] [data-note-link=unbound]", { hasText: "www.example.com" })
    .click();
  await page.getByRole("dialog", { name: "Link “www.example.com”" }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await opened(page), ["https://example.org/editor"]);
});

test("binding from the preview rechecks the token and survives a failed save", async (t) => {
  const target = await notes("/notes", "POST", { title: "Recheck target", markdown: "x" });
  const source = await notes("/notes", "POST", {
    title: "Recheck source",
    markdown: "Start [[Recheck target]] end.",
  });
  const { page, mod } = await openApp(t, harness);
  await selectNote(page, "Recheck source");
  await page.getByRole("button", { name: "Split", exact: true }).click();
  const preview = page.locator("[data-pane=preview]");
  await preview.locator("[data-note-link=unbound]").click();
  const dialog = page.getByRole("dialog", { name: "Link “Recheck target”" });
  await dialog.waitFor();
  // A unique exact title is preselected: one action confirms it.
  assert.equal(
    await dialog.getByRole("option", { selected: true }).locator("span.truncate").innerText(),
    "Recheck target",
  );
  // Saves fail while the link is chosen.
  await page.route(`**/api/notes/${source._id}`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 500, json: { error: "disk" } })
      : route.fallback(),
  );
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  const expected = `Start ${linkTo("Recheck target", target._id)} end.`;
  assert.equal(await editorText(page), expected);
  await page.getByText("Save failed", { exact: true }).waitFor();
  assert.equal((await notes("/notes/" + source._id)).markdown, source.markdown);
  await page.unroute(`**/api/notes/${source._id}`);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal((await notes("/notes/" + source._id)).markdown, expected);

  // The token moves while the dialog is open: it is found again by its
  // source and only that range changes.
  await page.locator(".cm-content").focus();
  await page.keyboard.press(mod + "+z");
  assert.equal(await editorText(page), source.markdown);
  await preview.locator("[data-note-link=unbound]").click();
  await dialog.waitFor();
  await editInEditor(page, 0, 0, "Moved. ");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await editorText(page), "Moved. " + expected);

  // A token deleted before the choice is never recreated.
  await page.locator(".cm-content").focus();
  await page.keyboard.press(mod + "+z");
  assert.equal(await editorText(page), "Moved. " + source.markdown);
  await preview.locator("[data-note-link=unbound]").click();
  await dialog.waitFor();
  await editInEditor(page, 0, -1, "Rewritten without the reference.");
  await page.keyboard.press("Enter");
  await page.getByText("The link changed before it could be updated. Nothing was changed.").waitFor();
  assert.equal(await editorText(page), "Rewritten without the reference.");
});

test("preview links in later groups of a large note map to their source", async (t) => {
  const target = await notes("/notes", "POST", { title: "Far target", markdown: "x" });
  const filler = (i) => `Paragraph ${i} about the orchard rows and ${"pears ".repeat(i % 20)}end.`;
  const paragraphs = Array.from({ length: 900 }, (_, i) => filler(i));
  // Early, middle and late links land in different preview groups.
  for (const i of [3, 450, 880]) paragraphs[i] += ` See [[Far target]] (${i}).`;
  const markdown = paragraphs.join("\n\n");
  assert.ok(markdown.length > 60_000);
  await notes("/notes", "POST", { title: "Far source", markdown });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Far source");
  await page.getByRole("button", { name: "Split", exact: true }).click();
  const preview = page.locator("[data-pane=preview]");
  const dialog = page.getByRole("dialog", { name: "Link “Far target”" });
  let expected = markdown;
  // Bind from the last link back, so earlier offsets stay unchanged.
  for (const i of [880, 450, 3]) {
    await preview.locator("p", { hasText: `(${i}).` }).locator("[data-note-link=unbound]").click();
    await dialog.waitFor();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    const at = expected.indexOf(`[[Far target]] (${i}).`);
    expected =
      expected.slice(0, at) + linkTo("Far target", target._id) + expected.slice(at + "[[Far target]]".length);
    assert.equal(await editorText(page), expected);
  }
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const saved = (await notes("/notes")).find((n) => n.title === "Far source");
  assert.equal((await notes("/notes/" + saved._id)).markdown, expected);
});
