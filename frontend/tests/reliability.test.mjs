import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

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

async function openNote(t, name) {
  const note = await notes("", "POST", {
    title: name,
    markdown: "Initial body",
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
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
      return route.fulfill({ response });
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
  const tag = page.getByPlaceholder("Add tags...");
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
  await page.getByTitle("New Note (Cmd+N)").click();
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
