import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  api,
  editInEditor,
  editorText,
  linkTo,
  nothingToFix,
  openApp,
  pullRemote,
  createRow,
  repair,
  selectNote,
  settle,
  startHarness,
} from "./links-helpers.mjs";

// The Links panel, Create and link, and repairs after trash, permanent
// deletion and revision restore. The backend has no Atlas: everything
// here works offline.

let harness, notes;
before(async () => {
  harness = await startHarness();
  notes = api(harness.base);
});
after(() => harness?.close());

const panel = (page) => page.getByTestId("links-panel");
const attention = (page) => panel(page).getByTestId("attention-item");
const byTitle = async (title) =>
  (await notes("/notes")).filter((n) => n.title === title);

/** Forwards one create request, then drops the reply on the floor. */
async function loseFirstCreateReply(page, sourceId) {
  const bodies = [];
  await page.route(`**/api/notes/${sourceId}/links/create`, async (route) => {
    bodies.push(route.request().postDataJSON());
    if (bodies.length > 1) return route.fallback();
    await route.fetch({
      url: `${harness.base}/api/notes/${sourceId}/links/create`,
    });
    await route.abort("connectionreset");
  });
  return bodies;
}

test("Create and link works offline and a lost reply is replayed, not repeated", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Garden plan",
    markdown: "Start [[Seedlings]] here.",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Garden plan");
  await attention(page).filter({ hasText: "Seedlings" }).waitFor();
  assert.match(await attention(page).first().innerText(), /Not linked/);

  const bodies = await loseFirstCreateReply(page, source._id);
  await repair(page, attention(page));
  const dialog = page.getByRole("dialog", { name: "Link “Seedlings”" });
  // Nothing has this title, so Return creates it.
  await createRow(dialog).and(dialog.getByRole("option", { selected: true })).waitFor();
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });

  const [created] = await byTitle("Seedlings");
  assert.ok(created, "the destination exists");
  assert.equal((await byTitle("Seedlings")).length, 1);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].operationId, bodies[1].operationId);
  const linked = `Start ${linkTo("Seedlings", created._id)} here.`;
  assert.equal(await editorText(page), linked);
  assert.equal((await notes("/notes/" + source._id)).markdown, linked);
  await panel(page).getByRole("button", { name: /^Open “Seedlings”/ }).waitFor();
  await nothingToFix(page);
  // The created note is in the sidebar and opens from the panel.
  await panel(page).getByRole("button", { name: /^Open “Seedlings”/ }).click();
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Seedlings",
  );
  // Its backlinks are based on the saved source.
  const group = panel(page).getByTestId("backlink-group");
  await group.filter({ hasText: "Garden plan" }).waitFor();
  await panel(page).getByTitle("Based on saved notes").waitFor();

  // Restoring the version from before the link brings back the unbound
  // reference. The destination stays, and its backlink goes away.
  const revisions = await notes(`/notes/${source._id}/revisions`);
  let before = null;
  for (const r of revisions) {
    const full = await notes(`/notes/${source._id}/revisions/${r.id}`);
    if (full.markdown === source.markdown) before = r;
  }
  assert.ok(before, "Create and link kept the displaced version");
  const current = await notes("/notes/" + source._id);
  await notes(`/notes/${source._id}/revisions/${before.id}/restore`, "POST", {
    mode: "replace",
    expectedUpdatedAt: current.updatedAt,
  });
  assert.equal((await notes("/notes/" + source._id)).markdown, source.markdown);
  await pullRemote(page);
  await panel(page).getByText("No notes link here.").waitFor();
  await selectNote(page, "Garden plan");
  assert.equal(await editorText(page), source.markdown);
  await attention(page).filter({ hasText: "Seedlings" }).waitFor();
});

test("edits typed while a note is created are kept, and failures change nothing", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Concurrent source",
    markdown: "Plan [[Compost]].",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Concurrent source");
  await attention(page).filter({ hasText: "Compost" }).waitFor();

  // The server refuses: nothing is created, the text is unchanged and the
  // dialog stays open to try again.
  await page.route(`**/api/notes/${source._id}/links/create`, (route) =>
    route.fulfill({ status: 400, json: { error: "no", code: "NOT_A_LINK" } }),
  );
  await repair(page, attention(page));
  let dialog = page.getByRole("dialog", { name: "Link “Compost”" });
  await createRow(dialog).click();
  await page.getByText("Couldn’t create the note. Nothing was changed.").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await page.unroute(`**/api/notes/${source._id}/links/create`);
  assert.equal(await editorText(page), source.markdown);
  assert.equal((await byTitle("Compost")).length, 0);

  // The reply is held while the author keeps typing.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route(`**/api/notes/${source._id}/links/create`, async (route) => {
    const response = await route.fetch({
      url: `${harness.base}/api/notes/${source._id}/links/create`,
    });
    await held;
    await route.fulfill({ response });
  });
  await repair(page, attention(page));
  dialog = page.getByRole("dialog", { name: "Link “Compost”" });
  await createRow(dialog).click();
  await dialog.getByRole("status").getByText(/^Creating “/).waitFor();
  // The request can't be cancelled, so the dialog can't be dismissed.
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  assert.equal(await dialog.getByRole("button", { name: "Leave unresolved" }).isDisabled(), true);
  assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isDisabled(), true);
  assert.equal(await dialog.isVisible(), true);
  await dialog.getByRole("status").getByText("Creating “Compost”…").waitFor();
  await editInEditor(page, -1, -1, " Typed meanwhile.");
  assert.equal(await editorText(page), "Plan [[Compost]]. Typed meanwhile.");
  release();
  await dialog.waitFor({ state: "detached" });
  const [created] = await byTitle("Compost");
  const expected = `Plan ${linkTo("Compost", created._id)}. Typed meanwhile.`;
  await page.waitForFunction(
    (text) =>
      document.querySelector(".cm-content").cmTile.root.view.state.doc.toString() === text,
    expected,
  );
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(700);
  assert.equal((await notes("/notes/" + source._id)).markdown, expected);
});

test("a create whose replies are all lost is replayed before the next save", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Lost source",
    markdown: "Grow [[Medlars]].",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Lost source");
  await attention(page).filter({ hasText: "Medlars" }).waitFor();
  // The server commits the first request, but no reply ever arrives until
  // the network comes back after the client's own retries.
  const bodies = [];
  let online = false;
  await page.route(`**/api/notes/${source._id}/links/create`, async (route) => {
    bodies.push(route.request().postDataJSON());
    if (online) return route.fallback();
    if (bodies.length === 1)
      await route.fetch({ url: `${harness.base}/api/notes/${source._id}/links/create` });
    await route.abort("connectionreset");
  });
  await repair(page, attention(page));
  const dialog = page.getByRole("dialog", { name: "Link “Medlars”" });
  await createRow(dialog).click();
  await page.getByText("The new note may have been created, but the reply was lost.").waitFor();
  await dialog.waitFor({ state: "detached" });
  assert.equal((await byTitle("Medlars")).length, 1, "the server committed");
  assert.equal(await editorText(page), source.markdown);

  // The author keeps typing. Before that save, the create is replayed with
  // the same operation ID, so the save uses the new version: no conflict.
  online = true;
  await editInEditor(page, -1, -1, " More.");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const [created] = await byTitle("Medlars");
  const expected = `Grow ${linkTo("Medlars", created._id)}. More.`;
  await page.waitForFunction(
    (text) =>
      document.querySelector(".cm-content").cmTile.root.view.state.doc.toString() === text,
    expected,
  );
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(700);
  assert.equal((await notes("/notes/" + source._id)).markdown, expected);
  assert.equal((await byTitle("Medlars")).length, 1);
  assert.ok(new Set(bodies.map((b) => b.operationId)).size === 1);
  // The automatic replay only looked the create up.
  assert.equal(bodies.at(-1).replayOnly, true);
  assert.equal(await page.getByRole("button", { name: "Save as copy" }).count(), 0);
});

/** Drops every create request before it reaches the server until `open()`. */
async function dropCreates(page, sourceId) {
  const bodies = [];
  let online = false;
  await page.route(`**/api/notes/${sourceId}/links/create`, async (route) => {
    bodies.push(route.request().postDataJSON());
    if (online) return route.fallback();
    await route.abort("connectionreset");
  });
  return { bodies, open: () => (online = true) };
}

async function uncertainCreate(page, sourceId, title) {
  const network = await dropCreates(page, sourceId);
  await repair(page, attention(page));
  const dialog = page.getByRole("dialog", { name: `Link “${title}”` });
  await createRow(dialog).click();
  await page.getByText("The new note may have been created, but the reply was lost.").waitFor();
  await dialog.waitFor({ state: "detached" });
  assert.equal((await byTitle(title)).length, 0, "nothing reached the server");
  return network;
}

test("an automatic replay never creates a note the author unlinked", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Unlinked source",
    markdown: "Grow [[Sorbus]].",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Unlinked source");
  await attention(page).filter({ hasText: "Sorbus" }).waitFor();
  const network = await uncertainCreate(page, source._id, "Sorbus");

  // The author removes the link. The replay before this save is a lookup:
  // no receipt, so nothing is created, and the save goes ahead.
  network.open();
  await editInEditor(page, 0, -1, "Grow nothing.");
  await page.getByText("The note wasn’t created. Select the link to try again.").waitFor();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(700);
  assert.equal((await notes("/notes/" + source._id)).markdown, "Grow nothing.");
  assert.equal((await byTitle("Sorbus")).length, 0);
  const replay = network.bodies.at(-1);
  assert.equal(replay.replayOnly, true);
  assert.equal(new Set(network.bodies.map((b) => b.operationId)).size, 1);
  assert.equal(await page.getByRole("button", { name: "Save as copy" }).count(), 0);
});

test("only the toast's Retry creates a note whose request never arrived", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Retry source",
    markdown: "Grow [[Rowan]].",
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Retry source");
  await attention(page).filter({ hasText: "Rowan" }).waitFor();
  const network = await uncertainCreate(page, source._id, "Rowan");

  network.open();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const [created] = await (async () => {
    for (let i = 0; i < 50; i++) {
      const found = await byTitle("Rowan");
      if (found.length) return found;
      await settle(100);
    }
    return [];
  })();
  assert.ok(created, "Retry created the note");
  const expected = `Grow ${linkTo("Rowan", created._id)}.`;
  await page.waitForFunction(
    (text) =>
      document.querySelector(".cm-content").cmTile.root.view.state.doc.toString() === text,
    expected,
  );
  assert.equal(network.bodies.at(-1).replayOnly, undefined);
  assert.equal(new Set(network.bodies.map((b) => b.operationId)).size, 1);

  // A later save no longer replays, and nothing is duplicated.
  const before = network.bodies.length;
  await editInEditor(page, -1, -1, " More.");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle(700);
  assert.equal(network.bodies.length, before);
  assert.equal((await notes("/notes/" + source._id)).markdown, `${expected} More.`);
  assert.equal((await byTitle("Rowan")).length, 1);
});

test("backlinks open the source at the occurrence even after it moved", async (t) => {
  const target = await notes("/notes", "POST", { title: "Hub", markdown: "Center" });
  const first = await notes("/notes", "POST", {
    title: "Spoke one",
    markdown: `Alpha ${linkTo("Hub", target._id)} and again ${linkTo("the hub", target._id)}.`,
  });
  await notes("/notes", "POST", {
    title: "Spoke two",
    markdown: `Beta ${linkTo("Hub", target._id)}.`,
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Hub");
  const groups = panel(page).getByTestId("backlink-group");
  await groups.nth(1).waitFor();
  const one = groups.filter({ hasText: "Spoke one" });
  assert.equal(await one.getByLabel("2 links").count(), 1);
  // Excerpts show labels, not IDs, and highlight the occurrence.
  assert.deepEqual(await one.locator("mark").allInnerTexts(), ["Hub", "the hub"]);
  assert.equal((await one.innerText()).includes(target._id), false);

  // The author edits Spoke one, and the save is held back: the index still
  // has the old offsets while the draft has moved them.
  await selectNote(page, "Spoke one");
  await page.route(`**/api/notes/${first._id}`, (route) =>
    route.request().method() === "PUT" ? new Promise(() => {}) : route.fallback(),
  );
  await editInEditor(page, 0, 0, "Inserted first. ");
  await selectNote(page, "Hub");
  await one.getByRole("button", { name: "Show “the hub” in “Spoke one”" }).click();
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Spoke one",
  );
  const selected = await page.evaluate(() => {
    const view = document.querySelector(".cm-content").cmTile.root.view;
    const { from, to } = view.state.selection.main;
    return view.state.sliceDoc(from, to);
  });
  assert.equal(selected, linkTo("the hub", target._id));
  assert.equal(
    await page.evaluate(() => document.activeElement?.classList.contains("cm-content")),
    true,
  );
});

test("trash and permanent deletion leave repairable links and never rebind by title", async (t) => {
  const target = await notes("/notes", "POST", { title: "Ledger", markdown: "Accounts" });
  const source = await notes("/notes", "POST", {
    title: "Ledger notes",
    markdown: `See ${linkTo("Ledger", target._id)}.`,
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Ledger notes");
  await panel(page).getByRole("button", { name: /^Open “Ledger”/ }).waitFor();

  await notes("/notes/" + target._id, "DELETE");
  await pullRemote(page);
  const item = attention(page).filter({ hasText: "Ledger" });
  await item.getByText("In Trash", { exact: true }).waitFor();
  await repair(page, item);
  const trashed = page.getByRole("dialog", { name: "Repair link" });
  await trashed.getByRole("option", { name: /In Trash/ }).click();
  await trashed.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Delete forever" }).last().waitFor();
  await page.locator("aside").getByRole("button").first().click();
  await selectNote(page, source.title);
  // A link that needs attention isn't listed again under Outgoing.
  assert.equal(await panel(page).getByRole("button", { name: /link text “Ledger”/ }).count(), 0);
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.locator("[data-pane=preview] [data-note-link=trashed]").waitFor();

  // Gone for good, and a different note now has the same title.
  await notes("/notes/" + target._id + "/permanent", "DELETE");
  const lookalike = await notes("/notes", "POST", { title: "Ledger", markdown: "New" });
  await pullRemote(page);
  await item.getByText("Missing note").waitFor();
  await page.locator("[data-pane=preview] [data-note-link=missing]").click();
  const dialog = page.getByRole("dialog", { name: "Repair link" });
  await dialog.waitFor();
  // Nothing is selected: redirecting a missing ID needs an explicit choice.
  assert.equal(await dialog.getByRole("option", { selected: true }).count(), 0);
  await page.keyboard.press("Enter");
  assert.equal(await dialog.isVisible(), true);
  // Only the panel can remember a link as left unresolved.
  assert.equal(await dialog.getByRole("button", { name: "Leave unresolved" }).count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await settle(600);
  assert.equal((await notes("/notes/" + source._id)).markdown, source.markdown);

  // Choosing the new note explicitly redirects the link.
  await page.locator("[data-pane=preview] [data-note-link=missing]").click();
  await dialog.waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await editorText(page), `See ${linkTo("Ledger", lookalike._id)}.`);
});

test("Return creates a note only from the link's own title or when nothing matches", async (t) => {
  await notes("/notes", "POST", { title: "Walnut harvest", markdown: "x" });
  await notes("/notes", "POST", { title: "Walnut", markdown: "First" });
  await notes("/notes", "POST", { title: "Walnut", markdown: "Second" });
  await notes("/notes", "POST", { title: "Nut host", markdown: "See [[Hazelnut]]." });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Nut host");
  await repair(page, attention(page).first());
  const dialog = page.getByRole("dialog", { name: "Link “Hazelnut”" });
  const marked = dialog.getByRole("option", { selected: true });
  await marked.getByText("Create “Hazelnut”").waitFor();
  const input = dialog.getByRole("combobox", { name: "Find a note" });
  // Typing to search: matches are listed, and nothing is marked.
  await input.fill("Waln");
  await dialog.getByRole("option", { name: /^Walnut harvest/ }).waitFor();
  assert.equal(await marked.count(), 0);
  await page.keyboard.press("Enter");
  assert.equal(await dialog.isVisible(), true);
  // Two notes have this title, so the author picks one or creates another.
  await input.fill("Walnut");
  await dialog.getByRole("option", { name: "Create another “Walnut”" }).waitFor();
  assert.equal(await marked.count(), 0);
  assert.equal((await byTitle("Walnut")).length, 2);
  await page.keyboard.press("ArrowUp");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal((await byTitle("Walnut")).length, 3);
});

test("malformed links are listed for repair with their source text", async (t) => {
  const malformed = "[Broken](inkleaf:note/xyz)";
  const source = await notes("/notes", "POST", {
    title: "Malformed host",
    markdown: `Fix ${malformed} soon.`,
  });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Malformed host");
  const item = attention(page).filter({ hasText: "Broken link" });
  await repair(page, item);
  const dialog = page.getByRole("dialog", { name: "Repair link" });
  await dialog.locator("code", { hasText: malformed }).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await repair(page, item, "Show in note");
  const selected = await page.evaluate(() => {
    const view = document.querySelector(".cm-content").cmTile.root.view;
    const { from, to } = view.state.selection.main;
    return view.state.sliceDoc(from, to);
  });
  assert.equal(selected, malformed);
  await repair(page, item, "Leave unresolved");
  await nothingToFix(page);
  assert.equal((await notes("/notes/" + source._id)).markdown, source.markdown);
});

test("the panel reports an index too large to use", async (t) => {
  const source = await notes("/notes", "POST", { title: "Huge note", markdown: "Body" });
  const { page } = await openApp(t, harness);
  await page.route(`**/api/notes/${source._id}/links?*`, async (route) => {
    const response = await route.fetch({
      url: harness.base + new URL(route.request().url()).pathname + "?" +
        new URL(route.request().url()).searchParams,
    });
    const json = await response.json();
    json.index.state = "too_large";
    await route.fulfill({ json });
  });
  await selectNote(page, "Huge note");
  await panel(page).getByTestId("links-too-large").waitFor();
});

for (const theme of ["dark", "light"]) {
  test(`the Links drawer works from the keyboard alone (${theme})`, async (t) => {
    const target = await notes("/notes", "POST", { title: `Key target ${theme}`, markdown: "x" });
    await notes("/notes", "POST", {
      title: `Key source ${theme}`,
      markdown: `Read [[Key target ${theme}]] and ${linkTo("it", target._id)}.`,
    });
    const { page } = await openApp(t, harness, {
      viewport: { width: 1000, height: 800 },
      init: `localStorage.setItem("inkleaf-theme", ${JSON.stringify(theme)});`,
    });
    assert.equal(
      await page.evaluate(() => document.documentElement.classList.contains("dark")),
      theme === "dark",
    );
    await selectNote(page, `Key source ${theme}`);
    await page.getByRole("button", { name: "Split", exact: true }).click();
    const toggle = page.getByRole("button", { name: "Links and related notes" });
    await toggle.focus();
    await page.keyboard.press("Enter");
    const drawer = page.getByRole("dialog", { name: "Links" });
    await drawer.waitFor();
    // Tab reaches the repair actions inside the drawer.
    const choose = drawer.getByTestId("attention-item").getByRole("button");
    for (let i = 0; i < 20 && !(await choose.evaluate((el) => el === document.activeElement)); i++)
      await page.keyboard.press("Tab");
    assert.equal(await choose.evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press("Enter");
    const picker = page.getByRole("dialog", { name: `Link “Key target ${theme}”` });
    await picker.waitFor();
    await page.keyboard.press("Enter");
    await picker.waitFor({ state: "detached" });
    assert.equal(
      await editorText(page),
      `Read ${linkTo(`Key target ${theme}`, (await byTitle(`Key target ${theme}`))[0]._id)} and ${linkTo("it", target._id)}.`,
    );
    // Link text is readable in this theme.
    const colors = await page.evaluate(() => {
      const link = document.querySelector("[data-pane=preview] .note-link");
      const style = getComputedStyle(link);
      return { color: style.color, background: getComputedStyle(document.body).backgroundColor };
    });
    assert.notEqual(colors.color, colors.background);
    // Escape closes the drawer and returns focus to its toggle.
    await drawer.focus();
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });
    assert.equal(await toggle.evaluate((el) => el === document.activeElement), true);
  });
}

test("the inline panel switches between Links and Related with arrow keys", async (t) => {
  await notes("/notes", "POST", { title: "Tabs host", markdown: "Body" });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Tabs host");
  const links = page.getByRole("tab", { name: "Links" });
  await links.focus();
  assert.equal(await links.getAttribute("aria-selected"), "true");
  await page.keyboard.press("ArrowRight");
  const related = page.getByRole("tab", { name: "Related" });
  assert.equal(await related.getAttribute("aria-selected"), "true");
  assert.equal(await related.evaluate((el) => el === document.activeElement), true);
  await page.getByRole("tabpanel", { name: "Related" }).waitFor();
  await page.keyboard.press("ArrowLeft");
  await panel(page).waitFor();
});

test("typing latency in Split with the Links panel open (informational)", async (t) => {
  const target = await notes("/notes", "POST", { title: "Latency target", markdown: "x" });
  const section = (i) =>
    `## Section ${i}\n\nSome *emphasis*, **bold** text, a [link](https://example.com/${i}) ` +
    `and ${linkTo("Latency target", target._id)} plus [[Unbound ${i % 50}]].\n\n` +
    `- item one\n- item two\n\n\`\`\`js\nconst value${i} = ${i} * 2;\n\`\`\`\n\n`;
  let body = "";
  for (let i = 0; body.length < 400_000; i++) body += section(i);
  await notes("/notes", "POST", { title: "Latency links", markdown: body });
  const { page, mod } = await openApp(t, harness, { viewport: { width: 1600, height: 900 } });
  page.setDefaultTimeout(30000);
  await selectNote(page, "Latency links");
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.locator("[data-pane=preview]").getByText("Section 0").waitFor();
  await panel(page).getByRole("button", { name: /^Open “Latency target”/ }).first().waitFor();
  assert.equal(await page.getByTestId("side-panel").isVisible(), true);
  await page.evaluate(() => {
    window.__samples = [];
    window.addEventListener(
      "keydown",
      () => {
        const start = performance.now();
        requestAnimationFrame(() =>
          setTimeout(() => window.__samples.push(performance.now() - start), 0),
        );
      },
      true,
    );
  });
  const editor = page.locator(".cm-content");
  await editor.focus();
  await editor.press(mod + "+Home");
  await page.evaluate(() => (window.__samples = []));
  await page.keyboard.type("x".repeat(40), { delay: 25 });
  await page.waitForFunction(() => window.__samples.length >= 40);
  const samples = (await page.evaluate(() => window.__samples)).sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
  const line = `split+links: ${body.length} chars, mean ${mean.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${samples.at(-1).toFixed(1)} ms`;
  t.diagnostic(line);
  console.log("[latency] " + line);
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await delay(300);
});
