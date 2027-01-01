import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { fulfillApi } from "./atlas-status.mjs";
import { chooseAction } from "./menu.mjs";

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../backend/dist/app.js");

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

async function notes(path = "", method = "GET", data) {
  const response = await fetch(base + "/api/notes" + path, {
    method,
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });
  assert.ok(response.ok);
  return response.json();
}

async function openNote(t, name, pageOptions) {
  const note = await notes("", "POST", {
    title: name,
    markdown: "Initial body",
  });
  const page = await browser.newPage(pageOptions);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    // A background poll can still be fulfilling a fetched response when
    // the assertion completes. Closing its context first disposes that body.
    // A failed test can also leave a deliberately held route unresolved.
    await page.unrouteAll({ behavior: t.passed ? "wait" : "ignoreErrors" });
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(5000);
  // No dev servers or user data. Serve the production bundle from disk and
  // direct every API request to our ephemeral Express instance.
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      const response = await route.fetch({
        url: base + url.pathname + url.search,
      });
      return fulfillApi(route, response);
    }
    if (url.pathname !== "/" && !url.pathname.startsWith("/assets/"))
      return route.abort();
    const file = url.pathname === "/" ? "/index.html" : url.pathname;
    return route.fulfill({
      path: fileURLToPath(new URL("../dist" + file, import.meta.url)),
    });
  });
  await page.goto("http://localhost:5173/");
  await page.locator("[data-note-row]").filter({ hasText: name }).click();
  const title = page.getByPlaceholder("Note title");
  const editor = page.locator(".cm-content");
  await editor.waitFor();
  return { page, title, editor, path: "/" + note._id };
}

test("Preview, title and tag changes save the latest merged draft", async (t) => {
  const { page, title, editor, path } = await openNote(t, "Merge");
  await editor.fill("Edited rapidly");
  await page.getByRole("button", { name: "Preview" }).click();
  await page.locator(".markdown-preview").getByText("Edited rapidly").waitFor();
  await title.fill("Changed title");
  const tag = page.getByPlaceholder("Add tag");
  await tag.fill("work");
  await tag.press("Enter");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const saved = await notes(path);
  assert.equal(saved.title, "Changed title");
  assert.equal(saved.markdown, "Edited rapidly");
  assert.deepEqual(saved.tags, ["work"]);
});

test("editing a new note does not cancel the previous save", async (t) => {
  const { page, title, editor, path } = await openNote(t, "Switch");
  await editor.fill("Pending before switch");
  await page.getByTitle(/^New note/).click();
  await page.waitForFunction(
    () =>
      document.querySelector('[placeholder="Note title"]').value === "Untitled",
  );
  await title.fill("Created while switching");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal((await notes(path)).markdown, "Pending before switch");
  assert.ok((await notes()).some((n) => n.title === "Created while switching"));
});

test("clean editors refresh and a stale save can recover as a copy", async (t) => {
  const { page, editor, title, path } = await openNote(t, "Refresh");
  await notes(path, "PUT", { markdown: "Remote clean update" });
  await page.route("**/api/sync/now", (route) =>
    route.fulfill({ json: { online: false, revision: 1 } }),
  );
  await page.locator('header button[title*="click to sync now"]').click();
  await editor.getByText("Remote clean update").waitFor();
  await notes(path, "PUT", { markdown: "Newer remote" });
  await title.fill("Conflict draft");
  await page.getByRole("button", { name: "Save as copy" }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('[placeholder="Note title"]').value ===
      "Conflict draft (Recovered)",
  );
  assert.equal((await notes(path)).markdown, "Newer remote");
  const copy = (await notes()).find(
    (n) => n.title === "Conflict draft (Recovered)",
  );
  assert.equal(copy.markdown, "Remote clean update");
});

test("a failed save survives reload and Retry reaches SQLite", async (t) => {
  const { page, title, path } = await openNote(t, "Recovery");
  await page.route(
    "**/api/notes" + path,
    (route) => route.fulfill({ status: 500, json: { error: "Unavailable" } }),
    { times: 1 },
  );
  await title.fill("Retry me");
  await page.getByText("Save failed", { exact: true }).waitFor();
  assert.equal((await notes(path)).title, "Recovery");
  await page.reload();
  await page.getByText("Recovered draft").waitFor();
  assert.equal(await title.inputValue(), "Retry me");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal((await notes(path)).title, "Retry me");
});

test("a superseded search cannot replace the keyboard selection", async (t) => {
  const { page } = await openNote(t, "Palette");
  await notes("", "POST", { title: "UniqueResult" });
  await page.reload();
  await page.getByText("UniqueResult", { exact: true }).waitFor();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/search?q=slow", async (route) => {
    await held;
    await route.fulfill({ json: [] });
  });
  await page.getByRole("button", { name: /Search/ }).click();
  const search = page.getByPlaceholder("Search notes", { exact: false });
  const started = page.waitForRequest("**/api/search?q=slow");
  await search.fill("slow");
  await started;
  const aborted = page.waitForEvent("requestfailed", (request) =>
    request.url().endsWith("?q=slow"),
  );
  await search.fill("UniqueResult");
  await page.getByRole("option", { name: /UniqueResult/ }).waitFor();
  release();
  await aborted;
  await search.press("ArrowDown");
  await search.press("Enter");
  await page.waitForFunction(
    () =>
      document.querySelector('[placeholder="Note title"]').value ===
      "UniqueResult",
  );
});

test("typing during a save uses the returned version without resetting the editor", async (t) => {
  const { page, editor, path } = await openNote(t, "In flight");
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(
    "**/api/notes" + path,
    async (route) => {
      const response = await route.fetch({ url: base + "/api/notes" + path });
      first.resolve();
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await editor.fill("First change");
  await first.promise;
  await editor.fill("Kept typing");
  release.resolve();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal((await notes(path)).markdown, "Kept typing");
  assert.ok(
    await editor.evaluate((element) => document.activeElement === element),
  );
});

test("reload before the timer fires keeps the unsent draft", async (t) => {
  const { page, editor, path } = await openNote(t, "Interrupted");
  await editor.fill("Unsent text");
  await page.reload();
  await page.getByText("Recovered draft").waitFor();
  assert.equal(await editor.innerText(), "Unsent text");
  assert.equal((await notes(path)).markdown, "Initial body");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal((await notes(path)).markdown, "Unsent text");
});

test("full browser storage cannot hide a created note or stop SQLite saves", async (t) => {
  const { page, title, editor } = await openNote(t, "Storage quota");
  const count = (await notes()).length;
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
  });
  await page.getByTitle(/^New note/).click();
  await page.getByText(/Couldn’t remember this preference/).waitFor();
  assert.equal(await title.inputValue(), "Untitled");
  assert.equal((await notes()).length, count + 1);
  await title.fill("Visible despite quota");
  await editor.fill("Saved without recovery storage");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const all = await notes();
  assert.equal(all.length, count + 1);
  assert.equal(
    all.find((n) => n.title === "Visible despite quota").markdown,
    "Saved without recovery storage",
  );
  await page
    .locator("[data-note-row]")
    .filter({ hasText: "Storage quota" })
    .click();
  assert.equal(await title.inputValue(), "Storage quota");
});

test("fast typing, cursor, find and undo survive save acknowledgements", async (t) => {
  const { page, editor, path } = await openNote(t, "Typing burst");
  const mod = (await page.evaluate(() => navigator.platform.includes("Mac")))
    ? "Meta"
    : "Control";
  await editor.focus();
  await editor.press("Home");
  await editor.press("ArrowRight");
  const burst = "abcdefghijklmnopqrstuvwxyz".repeat(3);
  await page.keyboard.type(burst);
  await editor.press(mod + "+f");
  await page.locator(".cm-search").waitFor();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const expected = "I" + burst + "nitial body";
  assert.equal(await editor.innerText(), expected);
  assert.equal((await notes(path)).markdown, expected);
  assert.ok(await page.locator(".cm-search").isVisible());
  await page.keyboard.press("Escape");
  await editor.focus();
  // Adjacent typing may still be grouped for undo after a fast autosave.
  // Move one character from the retained cursor to start a distinct edit.
  await editor.press("ArrowRight");
  await page.keyboard.type("!");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal(await editor.innerText(), "I" + burst + "n!itial body");
  await editor.press(mod + "+z");
  assert.equal(await editor.innerText(), expected);
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal((await notes(path)).markdown, expected);
});

test("a slow list read merges remote changes with saves, creates and trash in one request", async (t) => {
  const toTrash = await notes("", "POST", { title: "Trash during refresh" });
  const gone = await notes("", "POST", { title: "Removed elsewhere" });
  const { page, title, path } = await openNote(t, "Concurrent list");
  const remote = await notes("", "POST", {
    title: "Arrived from another device",
  });
  await notes("/" + gone._id, "DELETE");
  const held = Promise.withResolvers();
  let reads = 0;
  await page.route("**/api/notes", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    reads++;
    const snapshot = await notes();
    if (reads === 1) await held.promise;
    await route.fulfill({ json: snapshot });
  });
  await page.route("**/api/sync/now", (route) =>
    route.fulfill({ json: { online: false, revision: 1 } }),
  );
  const started = page.waitForRequest("**/api/notes");
  await page.locator('header button[title*="click to sync now"]').click();
  await started;
  await title.fill("Newer local acknowledgement");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const card = (name) =>
    page.locator("[data-note-row]").filter({ hasText: name });
  await card(toTrash.title).getByTitle("Move to trash").click();
  await card(toTrash.title).waitFor({ state: "detached" });
  const created = page.waitForResponse(
    (r) => r.url().endsWith("/api/notes") && r.request().method() === "POST",
  );
  await page.getByTitle(/^New note/).click();
  const added = await (await created).json();
  await page.waitForFunction(
    () =>
      document.querySelector('[placeholder="Note title"]').value === "Untitled",
  );
  held.resolve();
  await card(remote.title).waitFor();
  assert.equal(reads, 1);
  assert.equal(await card(gone.title).count(), 0);
  assert.equal(await card(toTrash.title).count(), 0);
  assert.equal(await card("Newer local acknowledgement").count(), 1);
  assert.equal((await notes(path)).title, "Newer local acknowledgement");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("inkleaf-active-note")),
    added._id,
  );
  assert.equal(await title.inputValue(), added.title);
});

test("a recovered draft with a lost acknowledgement can be discarded without a duplicate", async (t) => {
  const { page, title, path } = await openNote(t, "Lost acknowledgement");
  const count = (await notes()).length;
  await page.route(
    "**/api/notes" + path,
    async (route) => {
      const response = await route.fetch({ url: base + "/api/notes" + path });
      assert.equal(response.status(), 200);
      await route.abort();
    },
    { times: 1 },
  );
  await title.fill("Committed before crash");
  await page.getByText("Save failed", { exact: true }).waitFor();
  await page.reload();
  await page.getByText("Recovered draft").waitFor();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Note changed elsewhere").waitFor();
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByText("Note changed elsewhere").waitFor();
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await page
    .getByRole("button", { name: "Discard draft", exact: true })
    .click();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  assert.equal(await title.inputValue(), "Committed before crash");
  assert.equal((await notes()).length, count);
  assert.equal(
    await page.evaluate(
      (id) => localStorage.getItem("inkleaf-draft:" + id),
      path.slice(1),
    ),
    null,
  );
  await page.reload();
  await page.getByText("Saved locally", { exact: true }).waitFor();
});

test("discard after a 413 restores the saved body and unblocks Trash", async (t) => {
  const { page, editor, path } = await openNote(t, "Too large");
  // Produce a genuine Express 413 with a single oversized paste.
  page.setDefaultTimeout(15000);
  const rejected = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/notes" + path) && r.request().method() === "PUT",
  );
  await editor.focus();
  // Over the 8 MB note limit, so even the framed save path refuses it.
  await page.keyboard.insertText("x".repeat(8 * 1024 * 1024 + 1));
  assert.equal((await rejected).status(), 413);
  await page.getByText(/Too large to save/).waitFor();
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await page
    .getByRole("button", { name: "Discard draft", exact: true })
    .click();
  await editor.getByText("Initial body").waitFor();
  await page
    .locator("[data-note-row]")
    .filter({ hasText: "Too large" })
    .getByTitle("Move to trash")
    .click();
  await page.getByText(/moved to Trash/).waitFor();
  assert.equal(
    (await notes("/trash")).find((n) => n._id === path.slice(1)).markdown,
    "Initial body",
  );
});

async function openHistory(t, name) {
  const view = await openNote(t, name);
  const { page, editor } = view;
  await editor.fill("Second saved version");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await chooseAction(page, "Version history");
  const dialog = page.getByRole("dialog", { name: "Version history" });
  await dialog.getByRole("button").filter({ hasText: name }).click();
  await dialog.getByText("Initial body", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Current version" }).click();
  await dialog.getByText("Second saved version", { exact: true }).waitFor();
  return { ...view, dialog };
}

test("history compares saved versions offline and restores a separate copy", async (t) => {
  const { dialog, editor, path } = await openHistory(t, "History copy");
  await dialog.getByRole("button", { name: "Restore as copy" }).click();
  await dialog.waitFor({ state: "hidden" });
  await editor.getByText("Initial body").waitFor();
  assert.equal((await notes(path)).markdown, "Second saved version");
  const copies = (await notes()).filter(
    (n) => n.title === "History copy" && n._id !== path.slice(1),
  );
  assert.equal(copies.length, 1);
  assert.equal(copies[0].markdown, "Initial body");
});

test("confirmed replacement preserves the displaced version", async (t) => {
  const { editor, dialog, path } = await openHistory(t, "History replace");
  await dialog.getByRole("button", { name: "Replace current note" }).click();
  assert.equal((await notes(path)).markdown, "Second saved version");
  await dialog.getByRole("button", { name: "Replace note" }).click();
  await dialog.waitFor({ state: "hidden" });
  await editor.getByText("Initial body").waitFor();
  assert.equal((await notes(path)).markdown, "Initial body");
  const [prior] = await notes(path + "/revisions");
  assert.equal(
    (await notes(path + "/revisions/" + prior.id)).markdown,
    "Second saved version",
  );
});

test("an edit during comparison blocks replacement but allows a copy", async (t) => {
  const { dialog, path } = await openHistory(t, "History conflict");
  await dialog.getByRole("button", { name: "Replace current note" }).click();
  await notes(path, "PUT", { markdown: "A different device" });
  await dialog.getByRole("button", { name: "Replace note" }).click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /note changed/ })
    .waitFor();
  await dialog.getByRole("button", { name: "Restore as copy" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await notes(path)).markdown, "A different device");
});

test("a failed draft blocks replacement and survives restoring a copy", async (t) => {
  const { page, editor, path, dialog } = await openHistory(t, "History draft");
  await dialog.getByRole("button", { name: "Close history" }).click();
  await page.route("**/api/notes" + path, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 503, json: { error: "Save unavailable" } })
      : route.fallback(),
  );
  await editor.fill("Keep my unfinished draft");
  await page.getByText("Save failed", { exact: true }).waitFor();
  await chooseAction(page, "Version history");
  await dialog.getByRole("button").filter({ hasText: "History draft" }).click();
  assert.ok(
    await dialog
      .getByRole("button", { name: "Replace current note" })
      .isDisabled(),
  );
  await dialog.getByRole("button", { name: "Restore as copy" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page
    .locator("[data-note-row]")
    .filter({ hasText: "Keep my unfinished draft" })
    .click();
  await editor.getByText("Keep my unfinished draft").waitFor();
  assert.equal((await notes(path)).markdown, "Second saved version");
});

test("a keyboard user can inspect hybrid ranks without opening the note", async (t) => {
  const { page, path, title } = await openNote(t, "Inspect ranking");
  const target = await notes("", "POST", { title: "Orchard field notes" });
  await page.reload();
  await page.getByText(target.title, { exact: true }).waitFor();
  const contributions = [
    { pipeline: "text", rank: 2, weight: 0.4, contribution: 0.4 / 62 },
    { pipeline: "vector", rank: 1, weight: 0.6, contribution: 0.6 / 61 },
  ];
  await page.route("**/api/search?q=grafting", (route) =>
    route.fulfill({
      json: [
        {
          ...target,
          highlights: [],
          matchedBy: ["text", "vector"],
          score: 0.4 / 62 + 0.6 / 61,
          explanation: { engine: "hybrid", contributions },
        },
      ],
    }),
  );
  await page.getByRole("button", { name: /Search/ }).click();
  const input = page.getByPlaceholder("Search notes", { exact: false });
  await input.fill("grafting");
  const why = page.getByRole("button", { name: /Why this result/ });
  await why.waitFor();
  await input.press("Tab");
  await page.keyboard.press("Tab");
  assert.ok(await why.evaluate((button) => button === document.activeElement));
  await page.keyboard.press("Enter");
  await page.getByText("Keyword, rank 2").waitFor();
  await page.getByText("Semantic, rank 1").waitFor();
  await page.getByText((0.4 / 62 + 0.6 / 61).toFixed(6)).waitFor();
  assert.equal(await title.inputValue(), (await notes(path)).title);
  await page.keyboard.press("Space");
  assert.equal(await why.getAttribute("aria-expanded"), "false");
  await input.press("ArrowDown");
  await input.press("Enter");
  await page.waitForFunction(
    (name) =>
      document.querySelector('[placeholder="Note title"]').value === name,
    target.title,
  );
});

test("saved searches restore tags and local date bounds on results and suggestions", async (t) => {
  const { page } = await openNote(t, "Calendar filter", {
    timezoneId: "Pacific/Auckland",
  });
  const { getSqlite } = await import("../../backend/dist/db/sqlite.js");
  for (const [title, tag, date] of [
    ["Treeplan A", "garden.a/tree", "2025-09-27T12:00:00Z"],
    ["Treeplan B", "gardenXa", "2025-09-27T12:00:00Z"],
    ["Treeplan C", "garden.a", "2025-09-28T11:00:00Z"],
  ]) {
    const item = await notes("", "POST", { title, tags: [tag] });
    getSqlite()
      .prepare("UPDATE notes SET updated_at = ? WHERE id = ?")
      .run(Date.parse(date), item._id);
  }
  const open = async () => {
    await page.getByRole("button", { name: /Search/ }).click();
    await page.getByTestId("search-filters-toggle").click();
  };
  await open();
  const input = page.getByPlaceholder("Search notes", { exact: false });
  await input.fill("Treeplan");
  await page.getByTestId("search-filter-tags").fill("garden.a");
  await page.getByTestId("search-filter-from").fill("2025-09-28");
  const through = page.getByTestId("search-filter-through");
  await through.fill("2025-09-27");
  await page.getByRole("alert").waitFor();
  const requestFor = (pathname) =>
    page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname === pathname &&
        url.searchParams.get("modifiedBefore") === "2025-09-28T11:00:00.000Z"
      );
    });
  const calls = Promise.all([
    requestFor("/api/search"),
    requestFor("/api/search/autocomplete"),
  ]);
  await through.fill("2025-09-28");
  for (const request of await calls) {
    const params = new URL(request.url()).searchParams;
    assert.equal(params.get("modifiedFrom"), "2025-09-27T12:00:00.000Z");
    assert.equal(params.get("tags"), "garden.a");
  }
  await page.getByRole("option", { name: /Treeplan A/ }).waitFor();
  // Its title is suggested too, but a result is never listed twice.
  assert.equal(await page.getByRole("button", { name: "Treeplan A", exact: true }).count(), 0);
  assert.equal(await page.getByRole("option").count(), 1);
  await page.getByTestId("saved-query-name").fill("Spring garden");
  await page.getByTestId("saved-query-name").press("Enter");
  await page.getByTitle("Apply Spring garden").waitFor();
  await page.reload();
  await open();
  await page.getByTitle("Apply Spring garden").click();
  await page.getByRole("option", { name: /Treeplan A/ }).waitFor();
  assert.equal(await input.inputValue(), "Treeplan");
  assert.equal(await through.inputValue(), "2025-09-28");
  assert.equal(
    await page.getByTestId("search-filter-tags").inputValue(),
    "garden.a",
  );
  await page.getByTestId("search-filter-clear").click();
  await page.getByRole("option", { name: /Treeplan C/ }).waitFor();
  assert.equal(await page.getByRole("option").count(), 3);
  await page.getByRole("button", { name: "Delete Spring garden" }).click();
  await through.press("Escape");
  await page.getByTestId("command-palette").waitFor({ state: "hidden" });
  await page.reload();
  await open();
  assert.equal(await page.getByTitle("Apply Spring garden").count(), 0);
});

test("offline explanations and empty fallback work when saved-search storage is full", async (t) => {
  const { page } = await openNote(t, "Marigold");
  await page.evaluate(() => {
    localStorage.setItem("inkleaf-saved-searches", "invalid-json");
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "inkleaf-saved-searches")
        throw new DOMException("full", "QuotaExceededError");
      set.call(this, key, value);
    };
  });
  await page.getByRole("button", { name: /Search/ }).click();
  const input = page.getByPlaceholder("Search notes", { exact: false });
  await input.fill("Marigold");
  await page.getByRole("button", { name: /Why this result/ }).click();
  await page.getByText(/SQLite ranks keyword/).waitFor();
  await page.getByTestId("search-filters-toggle").click();
  await page.getByTestId("saved-query-name").fill("Flowers");
  await page.getByTestId("saved-query-save").click();
  await page.getByText(/storage is full or unavailable/).waitFor();
  assert.equal(await page.getByTitle("Apply Flowers").count(), 0);
  await input.fill("absolutelynomatches");
  await page.getByText("No results found").waitFor();
  await page
    .getByTestId("search-fallback-message")
    .filter({ hasText: /Atlas is offline/ })
    .waitFor();
});
