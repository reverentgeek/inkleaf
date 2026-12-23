import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  api,
  chooseCompletion,
  settledCompletions,
  clickEditorText,
  editInEditor,
  editorText,
  linkTo,
  openApp,
  opened,
  selectNote,
  settle,
  startHarness,
} from "./links-helpers.mjs";

// Review follow-ups: persisted "Leave unresolved", worker timing, the
// inline Create path, precise modifier-click and IME composition.

let harness, notes;
before(async () => {
  harness = await startHarness();
  notes = api(harness.base);
});
after(() => harness?.close());

const panel = (page) => page.getByTestId("links-panel");
const attention = (page) => panel(page).getByTestId("attention-item");
const prefs = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("inkleaf-preferences") ?? "null"));

test("Leave unresolved persists per device until the link changes", async (t) => {
  const source = await notes("/notes", "POST", {
    title: "Dismiss host",
    markdown: "One [[Walnut]] and two [[Walnut]] and [[Hazel]].",
  });
  const context = await harness.browser.newContext({ viewport: { width: 1400, height: 900 } });
  const { page } = await openApp(t, harness, { context });
  const writes = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/") && r.method() !== "GET") writes.push(r.url());
  });
  await selectNote(page, "Dismiss host");
  await attention(page).nth(2).waitFor();
  await page.keyboard.press("Escape");
  // Dismiss the second Walnut only.
  await attention(page).nth(1).getByRole("button", { name: "Leave unresolved" }).click();
  assert.equal(await attention(page).count(), 2);
  await panel(page).getByRole("button", { name: "Show 1 left unresolved" }).waitFor();
  const stored = await prefs(page);
  assert.equal(stored.version, 1);
  assert.equal(stored.dismissedLinks.length, 1);
  assert.ok(stored.dismissedLinks[0].startsWith(source._id + ":1:"));

  // A second window sees it, and its own favorite survives the merge.
  const { page: other } = await openApp(t, harness, { context });
  // After both windows' own cleanup.
  t.after(() => context.close());
  await selectNote(other, "Dismiss host");
  await attention(other).nth(1).waitFor();
  assert.equal(await attention(other).count(), 2);
  await other
    .locator('[placeholder="Note title"]')
    .locator("xpath=..")
    .getByRole("button", { name: "Add to favorites" })
    .click();
  await attention(other).last().getByRole("button", { name: "Leave unresolved" }).click();
  await page.waitForFunction(
    () => document.querySelectorAll("[data-testid=attention-item]").length === 1,
  );
  const merged = await prefs(page);
  assert.equal(merged.dismissedLinks.length, 2);
  assert.deepEqual(merged.favorites, [source._id]);

  // Reload: still dismissed. Showing them allows undoing one.
  await page.reload();
  await selectNote(page, "Dismiss host");
  await panel(page).getByRole("button", { name: "Show 2 left unresolved" }).click();
  assert.equal(await attention(page).count(), 3);
  assert.match(await attention(page).last().innerText(), /^Hazel/);
  await attention(page).last().getByRole("button", { name: "Needs attention" }).click();
  await panel(page).getByRole("button", { name: "Hide links left unresolved" }).click();
  assert.equal(await attention(page).count(), 2);

  // Editing the dismissed link's text brings it back.
  const text = await editorText(page);
  const second = text.indexOf("[[Walnut]]", text.indexOf("[[Walnut]]") + 1);
  await editInEditor(page, second + 2, second + 8, "Walnuts");
  await page.waitForFunction(
    () => document.querySelectorAll("[data-testid=attention-item]").length === 3,
  );
  // Nothing about dismissals ever reached the server, apart from the edit.
  assert.ok(writes.every((url) => url.endsWith(`/api/notes/${source._id}`)), writes.join());
});

test("corrupt or full preference storage never blocks Leave unresolved", async (t) => {
  await notes("/notes", "POST", { title: "Storage host", markdown: "See [[Pecan]]." });
  const { page } = await openApp(t, harness, {
    init: `
      localStorage.setItem("inkleaf-preferences", JSON.stringify({
        version: 1, favorites: ["a"], viewMode: "edit",
        dismissedLinks: ["bad key", 42, "x".repeat(500)],
      }));`,
  });
  await selectNote(page, "Storage host");
  await attention(page).first().waitFor();
  // Invalid entries were ignored, the valid fields kept.
  assert.deepEqual((await prefs(page)).favorites, ["a"]);
  // Storage is full: the choice applies for this session with a warning.
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await attention(page).getByRole("button", { name: "Leave unresolved" }).click();
  await page.getByText(/Couldn’t remember/).waitFor();
  await panel(page).getByText("Nothing to fix.").waitFor();
});

test("a version 1 record from before dismissals reads and upgrades in place", async (t) => {
  const source = await notes("/notes", "POST", { title: "Older prefs", markdown: "See [[Almond]]." });
  // As written by builds before Leave unresolved: same version, no field.
  const { page } = await openApp(t, harness, {
    init: `
      if (!sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem("inkleaf-preferences", JSON.stringify({
          version: 1, favorites: [${JSON.stringify(source._id)}], viewMode: "edit",
        }));
      }`,
  });
  await selectNote(page, "Older prefs");
  await attention(page).first().waitFor();
  await page
    .locator('[placeholder="Note title"]')
    .locator("xpath=..")
    .getByRole("button", { name: "Remove from favorites" })
    .waitFor();
  assert.equal(await page.getByText(/Couldn’t remember/).count(), 0);
  await attention(page).getByRole("button", { name: "Leave unresolved" }).click();
  await panel(page).getByText("Nothing to fix.").waitFor();
  const stored = await prefs(page);
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.favorites, [source._id]);
  assert.equal(stored.viewMode, "edit");
  assert.equal(stored.dismissedLinks.length, 1);
});

// A scan worker that takes 3.5 s per job, as a 400 KB paragraph can.
const SLOW_SCAN = `
const channel = new BroadcastChannel("scan-stub");
self.onmessage = (event) => {
  const { id } = event.data;
  self.postMessage({ id, started: true });
  channel.postMessage("job");
  const until = Date.now() + 3500;
  while (Date.now() < until) {}
  self.postMessage({ id, result: { tokens: [] } });
};`;

test("slow scans are timed from their start and superseded ones are dropped", async (t) => {
  await notes("/notes", "POST", { title: "Slow scan", markdown: "Body [[Fig]]" });
  const { page } = await openApp(t, harness, {
    beforeGoto: (p) =>
      p.route(/\/assets\/scanWorker-.*\.js$/, (route) =>
        route.fulfill({ contentType: "text/javascript", body: SLOW_SCAN }),
      ),
    init: `window.__scanJobs = 0;
      new BroadcastChannel("scan-stub").onmessage = () => window.__scanJobs++;`,
  });
  await selectNote(page, "Slow scan");
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  // Six edits while the first scan runs: only the newest waits.
  for (let i = 0; i < 6; i++) {
    await page.keyboard.type("x");
    await settle(300);
  }
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    assert.equal(await panel(page).getByText("Too large to check links while editing.").count(), 0);
    await settle(250);
  }
  await panel(page).getByText("Nothing to fix.").waitFor();
  const jobs = await page.evaluate(() => window.__scanJobs);
  assert.ok(jobs >= 2 && jobs <= 3, `${jobs} scans ran`);
});

test("formatting that never finishes times out and leaves the note alone", async (t) => {
  const note = await notes("/notes", "POST", { title: "Stuck format", markdown: "#  Title\n\n*  item" });
  const { page, mod } = await openApp(t, harness, {
    beforeGoto: (p) =>
      p.route(/\/assets\/formatWorker-.*\.js$/, (route) =>
        route.fulfill({
          contentType: "text/javascript",
          body: "self.onmessage = (e) => self.postMessage({ id: e.data.id, started: true });",
        }),
      ),
  });
  page.setDefaultTimeout(20000);
  await selectNote(page, "Stuck format");
  await page.locator(".cm-content").click();
  await page.keyboard.press(`${mod}+Shift+f`);
  await page.getByText("Formatting took too long. The note is unchanged.").waitFor();
  assert.equal(await editorText(page), note.markdown);
});

test("inline Create offers the duplicate prompt when the title exists", async (t) => {
  await notes("/notes", "POST", { title: "Chestnut", markdown: "Existing" });
  const host = await notes("/notes", "POST", { title: "Inline host", markdown: "" });
  const { page } = await openApp(t, harness);
  await selectNote(page, "Inline host");
  await page.locator(".cm-content").click();
  await page.keyboard.type("Plant [[chestnut");
  await settledCompletions(page, ["Create “chestnut”"]);
  await page
    .locator(".cm-tooltip-autocomplete li", { hasText: "Create “chestnut”" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Link “chestnut”" });
  await dialog.getByRole("button", { name: "Create and link" }).click();
  await dialog.getByText("A note with this title already exists.").waitFor();
  await dialog.getByRole("button", { name: /^Link “Chestnut”/ }).click();
  await dialog.waitFor({ state: "detached" });
  const [chestnut] = (await notes("/notes")).filter((n) => n.title === "Chestnut");
  assert.equal(await editorText(page), `Plant ${linkTo("chestnut", chestnut._id)}`);
  assert.equal((await notes("/notes")).filter((n) => n.title.toLowerCase() === "chestnut").length, 1);
  void host;
});

test("modifier-click right after a link is not on the link", async (t) => {
  await notes("/notes", "POST", {
    title: "Edge click",
    markdown: "[[www.example.com]] https://example.org/after",
  });
  const { page, mod } = await openApp(t, harness);
  await selectNote(page, "Edge click");
  // Points on the last `]` and on the space just after it.
  const charPoint = (index, fraction) =>
    page.evaluate(
      ([index, fraction]) => {
        const view = document.querySelector(".cm-content").cmTile.root.view;
        const from = view.coordsAtPos(index, 1);
        const to = view.coordsAtPos(index + 1, -1);
        return {
          x: from.left + (to.left - from.left) * fraction,
          y: (from.top + from.bottom) / 2,
        };
      },
      [index, fraction],
    );
  const end = "[[www.example.com]]".length;
  const modClick = async (point) => {
    await page.keyboard.down(mod);
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up(mod);
  };
  // The left half of the following space is the caret position at the
  // link's end, but not a character of the link.
  await modClick(await charPoint(end, 0.25));
  await settle(300);
  assert.equal(await page.getByRole("dialog").count(), 0);
  // The right half of the last bracket is on the link.
  await modClick(await charPoint(end - 1, 0.75));
  await page.getByRole("dialog", { name: "Link “www.example.com”" }).waitFor();
  await page.keyboard.press("Escape");
  await clickEditorText(page, "example.org/after", mod);
  assert.deepEqual(await opened(page), ["https://example.org/after"]);
});

test("the [[ picker works with IME composition", async (t) => {
  const garden = await notes("/notes", "POST", { title: "日本の庭", markdown: "苔" });
  await notes("/notes", "POST", { title: "IME host", markdown: "" });
  const { page } = await openApp(t, harness);
  await selectNote(page, "IME host");
  await page.locator(".cm-content").click();
  await page.keyboard.type("[[");
  const cdp = await page.context().newCDPSession(page);
  // Compose 日本 through two intermediate states, then commit it.
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
  // Nothing is chosen or replaced while composing.
  assert.match(await editorText(page), /^\[\[/);
  assert.ok(!(await editorText(page)).includes("inkleaf:"));
  await cdp.send("Input.insertText", { text: "日本" });
  await chooseCompletion(page, "日本の庭");
  await page.waitForFunction(
    (id) =>
      document
        .querySelector(".cm-content")
        .cmTile.root.view.state.doc.toString()
        .includes(id),
    garden._id,
  );
  assert.equal(await editorText(page), linkTo("日本の庭", garden._id));
});
