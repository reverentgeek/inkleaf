import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { fulfillApi } from "./atlas-status.mjs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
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

const PREFS = "inkleaf-preferences";
const wide = { viewport: { width: 1400, height: 900 } };

async function notes(path = "", method = "GET", data) {
  const response = await fetch(base + "/api/notes" + path, {
    method,
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json" },
  });
  assert.ok(response.ok);
  return response.json();
}

async function serve(page) {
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
}

// Serve the production bundle against this file's in-memory Express.
// `init` runs before the app on the first load only, so a reload sees
// whatever the app itself persisted.
async function openNote(t, name, { pageOptions = wide, init, markdown } = {}) {
  const note = await notes("", "POST", {
    title: name,
    markdown: markdown ?? "Initial body",
  });
  // An explicit context lets a test open a second window in the same profile.
  const context = await browser.newContext(pageOptions);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.unrouteAll({ behavior: t.passed ? "wait" : "ignoreErrors" });
    await context.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(5000);
  if (init) {
    await page.addInitScript(
      ([source, arg]) => {
        if (sessionStorage.getItem("test-init")) return;
        sessionStorage.setItem("test-init", "1");
        new Function("arg", source)(arg);
      },
      [init.source, init.arg],
    );
  }
  await serve(page);
  await page.goto("http://localhost:5173/");
  await page.locator("[data-note-row]").filter({ hasText: name }).first().click();
  const title = page.getByPlaceholder("Note title");
  const editor = page.locator(".cm-content");
  await editor.waitFor();
  const mod = (await page.evaluate(() => navigator.platform.includes("Mac")))
    ? "Meta"
    : "Control";
  return { page, title, editor, mod, id: note._id, path: "/" + note._id };
}

const favorites = (page) => page.getByRole("region", { name: "Favorites" });
const favoriteTitles = (page) =>
  favorites(page)
    .locator("[data-note-row] span.truncate")
    .allInnerTexts();
const storedPrefs = (page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)), PREFS);

// The header star sits beside the title input, outside the sidebar.
function titleStar(page) {
  return page
    .locator("div:has(> input[placeholder='Note title'])")
    .getByRole("button", { name: /favorites/ });
}

function card(page, name) {
  return page
    .locator("aside > div.flex-1 [data-note-row]")
    .filter({ hasText: name });
}

// Request a sync cycle that reports a new revision, so the list refetches.
let revision = 100;
async function pullRemote(page) {
  const next = ++revision;
  await page.route(
    "**/api/sync/now",
    (route) => route.fulfill({ json: { online: false, revision: next } }),
    { times: 1 },
  );
  const listed = page.waitForResponse(
    (r) => r.url().endsWith("/api/notes") && r.request().method() === "GET",
  );
  await page.locator('header button[title*="click to sync now"]').click();
  await listed;
}

test("favorites survive reload and rename, follow tag filters and never write notes", async (t) => {
  const beta = await notes("", "POST", {
    title: "Fav beta",
    tags: ["orchard"],
  });
  const { page, title, id, path } = await openNote(t, "Fav alpha");
  const before = await notes(path);
  const writes = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/") && request.method() !== "GET")
      writes.push(request.method() + " " + request.url());
  });

  // Star the older note first, so starring order differs from sort order.
  await card(page, "Fav beta").hover();
  await card(page, "Fav beta").getByRole("button", { name: "Add to favorites" }).click();
  await favorites(page).getByText("Fav beta").waitFor();
  await titleStar(page).click();
  assert.equal(await titleStar(page).getAttribute("aria-pressed"), "true");
  await favorites(page).getByText("Fav alpha").waitFor();
  // Same order as the Notes list (most recently modified first).
  assert.deepEqual(await favoriteTitles(page), ["Fav alpha", "Fav beta"]);
  assert.deepEqual(writes, []);
  assert.deepEqual(await storedPrefs(page), {
    version: 1,
    favorites: [beta._id, id],
    viewMode: "edit",
    dismissedLinks: [],
  });
  assert.equal((await notes(path)).updatedAt, before.updatedAt);

  await title.fill("Fav alpha renamed");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await favorites(page).getByText("Fav alpha renamed").waitFor();

  await page.reload();
  await favorites(page).getByText("Fav alpha renamed").waitFor();
  assert.equal(await titleStar(page).getAttribute("aria-pressed"), "true");

  // The tag filter applies to Favorites exactly as it does to Notes.
  await page.evaluate(() => localStorage.setItem("inkleaf-active-tag", "orchard"));
  await page.reload();
  await favorites(page).getByText("Fav beta").waitFor();
  assert.deepEqual(await favoriteTitles(page), ["Fav beta"]);

  // Unstarring removes the section entry without touching the note.
  await favorites(page).locator("[data-note-row]").hover();
  await favorites(page)
    .getByRole("button", { name: "Remove from favorites", exact: true })
    .click();
  // With none left under this filter, the section goes away.
  await favorites(page).waitFor({ state: "detached" });
  assert.deepEqual((await storedPrefs(page)).favorites, [id]);
  assert.equal((await notes("/" + beta._id)).updatedAt, beta.updatedAt);
});

test("corrupt preferences are ignored and failed persistence keeps the session usable", async (t) => {
  const kept = await notes("", "POST", { title: "Fav kept" });
  const { page, id } = await openNote(t, "Fav corrupt", {
    init: {
      source: `localStorage.setItem("${PREFS}", JSON.stringify({
        version: 1,
        favorites: [arg, 42, arg, ""],
        viewMode: "sideways",
      }));`,
      arg: kept._id,
    },
  });
  // Valid fields survive, invalid ones fall back to defaults.
  assert.deepEqual(await favoriteTitles(page), ["Fav kept"]);
  assert.equal(
    await page
      .getByRole("button", { name: "Edit", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );

  await page.evaluate((key) => localStorage.setItem(key, "{not json"), PREFS);
  await page.reload();
  await page.getByText("Fav corrupt").first().waitFor();
  assert.equal(await favorites(page).count(), 0);

  await page.evaluate((key) => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException("Full", "QuotaExceededError");
      return set.call(this, name, value);
    };
  }, PREFS);
  await titleStar(page).click();
  await page.getByText(/Couldn’t remember favorites or view mode/).waitFor();
  await favorites(page).getByText("Fav corrupt").waitFor();
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.locator("[data-pane=preview]").getByText("Initial body").waitFor();
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), PREFS), "{not json");
  assert.equal(
    (await notes("/" + id)).markdown,
    "Initial body",
  );
});

test("trash hides favorites, undo and restore bring the star back, a confirmed purge forgets it", async (t) => {
  const remote = await notes("", "POST", { title: "Fav remote" });
  const { page, id } = await openNote(t, "Fav trash");
  await titleStar(page).click();
  await card(page, "Fav remote").hover();
  await card(page, "Fav remote").getByRole("button", { name: "Add to favorites" }).click();
  await favorites(page).getByText("Fav remote").waitFor();

  // Local trash and Undo.
  await card(page, "Fav trash").hover();
  await card(page, "Fav trash").getByTitle("Move to trash").click();
  await favorites(page).getByText("Fav trash").waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Undo" }).click();
  await favorites(page).getByText("Fav trash").waitFor();

  // Restore from the Trash view.
  await card(page, "Fav trash").hover();
  await card(page, "Fav trash").getByTitle("Move to trash").click();
  await favorites(page).getByText("Fav trash").waitFor({ state: "detached" });
  assert.ok((await storedPrefs(page)).favorites.includes(id));
  await page.locator("aside").getByRole("button", { name: /^Trash/ }).click();
  await card(page, "Fav trash").hover();
  await card(page, "Fav trash").getByTitle("Restore note").click();
  await card(page, "Fav trash").waitFor({ state: "detached" });
  await page.getByTitle("Back to notes").click();
  await favorites(page).getByText("Fav trash").waitFor();

  // Remote trash and restore arrive through a sync revision.
  await notes("/" + remote._id, "DELETE");
  await pullRemote(page);
  await favorites(page).getByText("Fav remote").waitFor({ state: "detached" });
  await notes("/" + remote._id + "/restore", "POST");
  await pullRemote(page);
  await favorites(page).getByText("Fav remote").waitFor();

  // A failed purge keeps the ID. A confirmed purge forgets it.
  await card(page, "Fav trash").hover();
  await card(page, "Fav trash").getByTitle("Move to trash").click();
  await page.locator("aside").getByRole("button", { name: /^Trash/ }).click();
  await page.route(
    "**/api/notes/" + id + "/permanent",
    (route) => route.fulfill({ status: 500, json: { error: "Unavailable" } }),
    { times: 1 },
  );
  await card(page, "Fav trash").hover();
  await card(page, "Fav trash").getByTitle("Delete forever").click();
  const failed = page.waitForResponse((r) => r.url().endsWith("/permanent"));
  await page.getByRole("button", { name: "Delete forever", exact: true }).last().click();
  assert.equal((await failed).status(), 500);
  await card(page, "Fav trash").waitFor();
  assert.ok((await storedPrefs(page)).favorites.includes(id));
  await card(page, "Fav trash").hover();
  await card(page, "Fav trash").getByTitle("Delete forever").click();
  const asked = page.waitForResponse((r) => r.url().endsWith(`/${id}/permanent`));
  await page.getByRole("button", { name: "Delete forever", exact: true }).last().click();
  await card(page, "Fav trash").waitFor({ state: "detached" });
  // A confirmed local purge forgets the star.
  await asked;
  await page.waitForFunction(
    ([key, purged]) => !JSON.parse(localStorage.getItem(key)).favorites.includes(purged),
    [PREFS, id],
  );
  assert.deepEqual((await storedPrefs(page)).favorites, [remote._id]);
});

// Only the server's confirmation counts. A stale Trash list must not make
// this window forget a note that was restored on another device.
test("Delete forever on a note restored elsewhere keeps its star", async (t) => {
  const { page, id } = await openNote(t, "Fav restored elsewhere");
  await titleStar(page).click();
  await card(page, "Fav restored elsewhere").hover();
  await card(page, "Fav restored elsewhere").getByTitle("Move to trash").click();
  await page.locator("aside").getByRole("button", { name: /^Trash/ }).click();
  await card(page, "Fav restored elsewhere").waitFor();
  await notes("/" + id + "/restore", "POST");
  await card(page, "Fav restored elsewhere").hover();
  await card(page, "Fav restored elsewhere").getByTitle("Delete forever").click();
  const refused = page.waitForResponse((r) => r.url().endsWith("/permanent"));
  await page.getByRole("button", { name: "Delete forever", exact: true }).last().click();
  assert.equal((await refused).status(), 404);
  assert.deepEqual((await storedPrefs(page)).favorites, [id]);
  await page.reload();
  await favorites(page).getByText("Fav restored elsewhere").waitFor();
});

test("Empty Trash forgets exactly the favorites the server purged", async (t) => {
  const gone = await notes("", "POST", { title: "Fav emptied" });
  const { page, id } = await openNote(t, "Fav stale trash");
  await titleStar(page).click();
  await card(page, "Fav emptied").hover();
  await card(page, "Fav emptied").getByRole("button", { name: "Add to favorites" }).click();
  for (const name of ["Fav stale trash", "Fav emptied"]) {
    await card(page, name).hover();
    await card(page, name).getByTitle("Move to trash").click();
    await card(page, name).waitFor({ state: "detached" });
  }
  await page.locator("aside").getByRole("button", { name: /^Trash/ }).click();
  await card(page, "Fav stale trash").waitFor();
  // Another device restores one. This window's Trash list is now stale.
  await notes("/" + id + "/restore", "POST");
  await page.getByRole("button", { name: "Empty", exact: true }).click();
  const emptied = page.waitForResponse(
    (r) => r.url().endsWith("/api/notes/trash") && r.request().method() === "DELETE",
  );
  await page.getByRole("button", { name: "Empty Trash", exact: true }).click();
  const { ids } = await (await emptied).json();
  assert.ok(ids.includes(gone._id) && !ids.includes(id));
  await page.waitForFunction(
    ([key, purged]) => !JSON.parse(localStorage.getItem(key)).favorites.includes(purged),
    [PREFS, gone._id],
  );
  assert.deepEqual((await storedPrefs(page)).favorites, [id]);
  await page.reload();
  await favorites(page).getByText("Fav stale trash").waitFor();
});

test("favorites made in two windows merge, and a newer record is never overwritten", async (t) => {
  const other = await notes("", "POST", { title: "Fav window two" });
  const { page, id } = await openNote(t, "Fav window one");
  // A second window in the same profile shares localStorage.
  // Closing the test's context also closes this page if an assertion fails.
  const second = await page.context().newPage();
  await serve(second);
  await second.goto(page.url());
  await card(second, "Fav window two").waitFor();
  await titleStar(page).click();
  await favorites(second).getByText("Fav window one").waitFor();
  await card(second, "Fav window two").hover();
  await card(second, "Fav window two")
    .getByRole("button", { name: "Add to favorites" })
    .click();
  await favorites(page).getByText("Fav window two").waitFor();
  assert.deepEqual((await storedPrefs(page)).favorites, [id, other._id]);
  // A view mode change in one window keeps the other's favorites.
  await second.getByRole("button", { name: "Split", exact: true }).click();
  assert.deepEqual(await storedPrefs(page), {
    version: 1,
    favorites: [id, other._id],
    viewMode: "split",
    dismissedLinks: [],
  });
  await second.unrouteAll({ behavior: "wait" });
  await second.close();

  const future = JSON.stringify({ version: 2, favorites: { kept: true } });
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [PREFS, future]);
  await titleStar(page).click();
  await page.getByText(/A newer Inkleaf saved these preferences/).waitFor();
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), PREFS), future);
  await page.reload();
  await page.getByText("Fav window one").first().waitFor();
  assert.equal(await favorites(page).count(), 0);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), PREFS), future);
});

test("Format does nothing to the hidden editor in Preview", async (t) => {
  const { page, editor, mod, path } = await openNote(t, "Format hidden", {
    markdown: "*   item",
  });
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.locator("[data-pane=preview]").getByText("item").waitFor();
  await page.keyboard.press(mod + "+Shift+f");
  // Prettier is asynchronous. Give a misdirected format time to land.
  await page.waitForTimeout(800);
  // innerText is empty while hidden, so read the document text.
  assert.equal(await editor.textContent(), "*   item");
  assert.equal((await notes(path)).markdown, "*   item");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.keyboard.press(mod + "+Shift+f");
  await page.waitForFunction(
    () => document.querySelector(".cm-content").innerText === "- item",
  );
});

test("failed or partial list fetches never prune favorites", async (t) => {
  const { page, id } = await openNote(t, "Fav offline");
  await titleStar(page).click();
  await favorites(page).getByText("Fav offline").waitFor();

  await page.route("**/api/notes", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 500, json: { error: "Unavailable" } })
      : route.fallback(),
  );
  await page.route("**/api/notes/trash", (route) =>
    route.fulfill({ status: 500, json: { error: "Unavailable" } }),
  );
  await page.reload();
  await page.getByText("No notes yet", { exact: false }).waitFor();
  assert.deepEqual((await storedPrefs(page)).favorites, [id]);

  // A successful but incomplete response is not a purge either.
  await page.unroute("**/api/notes");
  await page.unroute("**/api/notes/trash");
  await page.route("**/api/notes", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: [] })
      : route.fallback(),
  );
  await page.reload();
  await page.getByText("No notes yet", { exact: false }).waitFor();
  assert.deepEqual((await storedPrefs(page)).favorites, [id]);

  await page.unroute("**/api/notes");
  await page.reload();
  await favorites(page).getByText("Fav offline").waitFor();
});

test("one editor keeps cursor, undo and Find through Edit, Split and Preview", async (t) => {
  const { page, editor, mod } = await openNote(t, "Split state");
  await editor.focus();
  await editor.press("Home");
  await editor.press("ArrowRight");
  await page.keyboard.type("XYZ");
  await page.locator(".cm-editor").evaluate((el) => (el.dataset.marker = "kept"));
  await editor.press(mod + "+f");
  await page.locator(".cm-search").waitFor();
  const marker = () =>
    page.locator(".cm-editor").evaluateAll((els) => els.map((el) => el.dataset.marker));

  await page.getByRole("button", { name: "Split", exact: true }).click();
  const panes = page.locator("[data-layout]");
  assert.equal(await panes.getAttribute("data-layout"), "split");
  await page.locator("[data-pane=preview]").getByText("IXYZnitial body").waitFor();
  assert.deepEqual(await marker(), ["kept"]);
  assert.ok(await page.locator(".cm-search").isVisible());

  // Typing in Split reaches the deferred preview.
  await editor.focus();
  await page.keyboard.type("Q");
  await page.locator("[data-pane=preview]").getByText("IXYZQnitial body").waitFor();

  // Preview hides the editor from keyboard and accessibility tree.
  await editor.press(mod + "+Shift+e");
  assert.equal(await panes.getAttribute("data-layout"), "preview");
  const hidden = page.locator("[data-pane=editor]");
  assert.equal(await hidden.getAttribute("aria-hidden"), "true");
  assert.ok(await hidden.evaluate((el) => el.inert));
  assert.deepEqual(await marker(), ["kept"]);
  assert.ok(await page.evaluate(() => !document.querySelector(".cm-content").contains(document.activeElement)));
  await page.keyboard.press("Tab");
  assert.ok(
    await page.evaluate(
      () => !document.querySelector("[data-pane=editor]").contains(document.activeElement),
    ),
  );

  // Edit returns focus to the same editor at the same cursor.
  await page.locator("body").evaluate(() => document.activeElement?.blur());
  await page.keyboard.press(mod + "+e");
  assert.equal(await panes.getAttribute("data-layout"), "edit");
  await page.waitForFunction(() =>
    document.querySelector(".cm-content").contains(document.activeElement),
  );
  assert.deepEqual(await marker(), ["kept"]);
  assert.ok(await page.locator(".cm-search").isVisible());
  await page.keyboard.type("!");
  assert.equal(await editor.innerText(), "IXYZQ!nitial body");

  // Undo history from before every switch is still available.
  for (let i = 0; i < 4 && (await editor.innerText()) !== "Initial body"; i++)
    await editor.press(mod + "+z");
  assert.equal(await editor.innerText(), "Initial body");
  await page.getByText("Saved locally", { exact: true }).waitFor();
});

test("Split collapses to the editor in narrow windows and restores on resize", async (t) => {
  const { page, editor } = await openNote(t, "Split resize");
  await page.locator(".cm-editor").evaluate((el) => (el.dataset.marker = "kept"));
  await page.getByRole("button", { name: "Split", exact: true }).click();
  const panes = page.locator("[data-layout]");
  assert.equal(await panes.getAttribute("data-layout"), "split");
  const widths = await page.locator("[data-pane]").evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().width),
  );
  assert.ok(widths.every((w) => w >= 300), String(widths));

  await page.setViewportSize({ width: 760, height: 900 });
  await page.getByTestId("split-collapsed").waitFor();
  assert.equal(await panes.getAttribute("data-layout"), "edit");
  assert.equal(await page.locator("[data-pane=preview]").count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Split", exact: true }).getAttribute("aria-pressed"),
    "true",
  );
  await editor.focus();
  await page.keyboard.type("Narrow ");
  assert.equal((await storedPrefs(page)).viewMode, "split");

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.locator("[data-pane=preview]").getByText("Narrow", { exact: false }).waitFor();
  assert.equal(await panes.getAttribute("data-layout"), "split");
  assert.equal(
    await page.locator(".cm-editor").evaluate((el) => el.dataset.marker),
    "kept",
  );

  // Both themes render Split from the existing tokens.
  const previewBg = () =>
    page
      .locator("[data-pane=preview]")
      .evaluate((el) => getComputedStyle(el.closest(".bg-ink-bg")).backgroundColor);
  const darkBg = await previewBg();
  await chooseAction(page, "Light theme");
  await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));
  assert.notEqual(await previewBg(), darkBg);
  assert.equal(await panes.getAttribute("data-layout"), "split");

  // The preference survives a reload. A narrow reload collapses before paint.
  await page.setViewportSize({ width: 700, height: 900 });
  await page.reload();
  await page.getByTestId("split-collapsed").waitFor();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.locator("[data-pane=preview]").waitFor();
});

test("Split takes priority over the right panel, which moves to a drawer first", async (t) => {
  const { page, mod } = await openNote(t, "Split priority");
  const layout = async (width) => {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForFunction(() => document.querySelector("[data-panel]"));
    // Let the ResizeObserver and media query settle.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
    return {
      panel: await page.locator("[data-panel]").getAttribute("data-panel"),
      mode: await page.locator("[data-layout]").getAttribute("data-layout"),
    };
  };
  const panes = () =>
    page.locator("[data-pane]").evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect().width),
    );

  // Edit keeps the 1.8.0 rule: the panel is inline from 1,024 px.
  assert.deepEqual(await layout(1024), { panel: "inline", mode: "edit" });
  assert.deepEqual(await layout(1023), { panel: "drawer", mode: "edit" });

  await page.getByRole("button", { name: "Split", exact: true }).click();
  // Shrinking: 272 px sidebar + 2 x 300 px panes + 256 px panel.
  const shrinking = [
    // The extra pixel is the divider between the panes.
    [1400, "inline", "split"],
    [1129, "inline", "split"],
    [1128, "drawer", "split"],
    [1024, "drawer", "split"],
    [1023, "drawer", "split"],
    [873, "drawer", "split"],
    [872, "drawer", "edit"],
    [700, "drawer", "edit"],
  ];
  for (const [width, panel, mode] of shrinking) {
    assert.deepEqual(await layout(width), { panel, mode }, `at ${width}px`);
    if (width === 873 || width === 1129) {
      const widths = await panes();
      assert.ok(widths.every((w) => w >= 300), `${width}px: ${widths}`);
    }
  }
  await page.getByTestId("split-collapsed").waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Split", exact: true }).getAttribute("aria-pressed"),
    "true",
  );
  // Growing restores each layout in turn.
  for (const [width, panel, mode] of [...shrinking].reverse())
    assert.deepEqual(await layout(width), { panel, mode }, `growing to ${width}px`);
  // Inline again at full width, where the same button hides and shows it.
  const panelButton = page.getByRole("button", { name: "Links and related notes" });
  await page.getByTestId("side-panel").waitFor();
  await panelButton.click();
  await page.getByTestId("side-panel").waitFor({ state: "detached" });
  assert.equal(await panelButton.getAttribute("aria-expanded"), "false");
  assert.deepEqual(await layout(1400), { panel: "hidden", mode: "split" });
  await panelButton.click();
  await page.getByTestId("side-panel").waitFor();
  assert.equal(await panelButton.getAttribute("aria-expanded"), "true");

  // Hiding the left sidebar gives Split room for the inline panel.
  assert.deepEqual(await layout(1024), { panel: "drawer", mode: "split" });
  assert.match(
    await page.getByRole("button", { name: "Links and related notes" }).getAttribute("title"),
    /make room for Split/,
  );
  await page.keyboard.press(mod + "+\\");
  assert.deepEqual(await layout(1024), { panel: "inline", mode: "split" });
  await page.keyboard.press(mod + "+\\");
  assert.deepEqual(await layout(1024), { panel: "drawer", mode: "split" });

  // The drawer is a keyboard-managed dialog.
  const toggle = page.getByRole("button", { name: "Links and related notes" });
  await toggle.focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", { name: "Links" });
  await drawer.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.ok(await drawer.evaluate((el) => el.contains(document.activeElement)));
  await page.keyboard.press("Tab");
  assert.ok(await drawer.evaluate((el) => el.contains(document.activeElement)));
  const drawerBg = () =>
    drawer.evaluate((el) => getComputedStyle(el).backgroundColor);
  const darkBg = await drawerBg();
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  assert.notEqual(await drawerBg(), darkBg);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  assert.ok(await toggle.evaluate((el) => el === document.activeElement));
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("[data-layout]").getAttribute("data-layout"), "split");
});

test("the Related drawer traps focus, yields to shortcuts and never outlives its note", async (t) => {
  const titles = ["Drawer one", "Drawer two", "Drawer three"];
  const related = [];
  for (const title of titles)
    related.push({ ...(await notes("", "POST", { title })), score: 0.9 });
  const { page, mod, id } = await openNote(t, "Drawer host", {
    pageOptions: { viewport: { width: 1000, height: 900 } },
  });
  // Online, so Related notes lists three focusable results.
  let revision = 0;
  const status = () => ({
    online: true,
    syncing: false,
    lastSyncAt: new Date().toISOString(),
    lastError: null,
    pendingPush: 0,
    pendingEmbeddings: 0,
    revision,
  });
  await page.route(/\/api\/sync(\/now)?$/, (route) => route.fulfill({ json: status() }));
  let results = related;
  await page.route("**/api/semantic/related/**", (route) => route.fulfill({ json: results }));
  await page.reload();
  const toggle = page.getByRole("button", { name: "Links and related notes" });
  const drawer = page.getByRole("dialog", { name: "Related notes" });
  const focusedIn = (locator) =>
    locator.evaluate((el) => el.contains(document.activeElement));
  const relatedTab = drawer.getByRole("tab", { name: "Related" });
  // The drawer opens on the tab used last.
  const showRelated = async () => {
    const tab = page.getByRole("dialog").getByRole("tab", { selected: true });
    await tab.waitFor();
    assert.ok(await tab.evaluate((el) => el === document.activeElement));
    if ((await tab.innerText()) === "Links") await page.keyboard.press("ArrowRight");
  };
  const open = async () => {
    // Until the app reacts to a resize, the same button hides the inline panel.
    await page.locator("[data-panel=drawer]").waitFor();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await showRelated();
    await drawer.getByRole("button", { name: /Drawer three/ }).waitFor();
  };

  await open();
  assert.ok(await relatedTab.evaluate((el) => el === document.activeElement));
  // Everything behind the modal drawer refuses focus.
  const refusesFocus = (locator) =>
    locator.evaluate((el) => {
      el.focus();
      return document.activeElement !== el;
    });
  assert.ok(await refusesFocus(page.locator("aside button").first()));
  assert.ok(await refusesFocus(page.getByRole("button", { name: "Split", exact: true })));
  assert.ok(await refusesFocus(page.locator("header button").first()));
  assert.ok(await relatedTab.evaluate((el) => el === document.activeElement));
  // Copy and select all are not app shortcuts. The drawer stays open.
  await page.keyboard.press(mod + "+a");
  await page.keyboard.press(mod + "+c");
  assert.equal(await drawer.count(), 1);
  assert.ok(await focusedIn(drawer));
  // Shift+Tab from the first item wraps to the last, Tab wraps back.
  await page.keyboard.press("Shift+Tab");
  assert.ok(
    await drawer.getByRole("button", { name: /Drawer three/ })
      .evaluate((el) => el === document.activeElement),
  );
  await page.keyboard.press("Tab");
  assert.ok(await relatedTab.evaluate((el) => el === document.activeElement));
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    assert.ok(await focusedIn(drawer));
  }

  // A global shortcut closes the drawer first, then acts.
  await page.keyboard.press(mod + "+k");
  await drawer.waitFor({ state: "detached" });
  await page.getByTestId("command-palette").waitFor();
  assert.ok(await focusedIn(page.getByTestId("command-palette")));
  await page.keyboard.press("Escape");
  await page.getByTestId("command-palette").waitFor({ state: "hidden" });

  // Widening moves the panel inline and keeps focus inside it.
  await open();
  await page.setViewportSize({ width: 1400, height: 900 });
  await drawer.waitFor({ state: "detached" });
  const inline = page.getByTestId("side-panel");
  await inline.waitFor();
  // The inline panel is still loading its results, so focus goes to the
  // editor. Either way it never falls to the page body.
  await page.waitForFunction(
    () =>
      document.querySelector("[data-testid=side-panel]").contains(document.activeElement) ||
      document.querySelector(".cm-content").contains(document.activeElement),
  );

  // In Preview the editor is inert. With nothing focusable in the panel,
  // widening focuses the panel itself.
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  results = [];
  await page.reload();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await showRelated();
  await drawer.getByText("No related notes found").waitFor();
  await page.setViewportSize({ width: 1400, height: 900 });
  await drawer.waitFor({ state: "detached" });
  await page.waitForFunction(
    () => document.activeElement === document.querySelector("[data-testid=side-panel]"),
  );
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  results = related;
  await page.reload();
  await page.getByRole("button", { name: "Edit", exact: true }).waitFor();

  // Choosing a related note opens it with the drawer closed.
  await page.setViewportSize({ width: 1000, height: 900 });
  await open();
  await drawer.getByRole("button", { name: /Drawer two/ }).click();
  await drawer.waitFor({ state: "detached" });
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Drawer two",
  );
  assert.ok(await toggle.evaluate((el) => el === document.activeElement));

  // A remote trash of the open note removes the workspace. The next note
  // opens with the drawer closed and focus untouched.
  await open();
  await notes("/" + related[1]._id, "DELETE");
  revision++;
  // Depending on which list read lands first, the note shows in Trash or
  // the selection clears. Either way the workspace and drawer are gone.
  await page
    .getByText(/In Trash|No note selected/)
    .first()
    .waitFor({ timeout: 10000 });
  assert.equal(await drawer.count(), 0);
  await card(page, "Drawer host").click();
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Drawer host",
  );
  assert.equal(await drawer.count(), 0);
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(id.length, 24);
});

test("Split is reachable and operable from the keyboard in a narrow window", async (t) => {
  const { page, mod } = await openNote(t, "Split keyboard", {
    pageOptions: { viewport: { width: 760, height: 900 } },
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("Edit").focus();
  await page.keyboard.press("Tab");
  assert.ok(await button("Split").evaluate((el) => el === document.activeElement));
  // A visible focus ring for keyboard focus.
  assert.ok(await button("Split").evaluate((el) => el.matches(":focus-visible")));
  assert.notEqual(
    await button("Split").evaluate((el) => getComputedStyle(el).outlineStyle),
    "none",
  );
  await page.keyboard.press("Space");
  assert.equal(await button("Split").getAttribute("aria-pressed"), "true");
  assert.equal(await button("Edit").getAttribute("aria-pressed"), "false");
  // Too narrow for two panes: the editor stays usable and says why.
  await page.getByTestId("split-collapsed").waitFor();
  assert.equal(await page.locator("[data-layout]").getAttribute("data-layout"), "edit");
  await page.keyboard.press(mod + "+Shift+e");
  assert.equal(await button("Preview").getAttribute("aria-pressed"), "true");
  await button("Split").focus();
  await page.keyboard.press("Enter");
  assert.equal(await button("Split").getAttribute("aria-pressed"), "true");
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.locator("[data-layout=split]").waitFor();
  await page.keyboard.press(mod + "+e");
  assert.equal(await page.locator("[data-layout]").getAttribute("data-layout"), "edit");
});

test("the header menu works from the keyboard and offers only what applies", async (t) => {
  const { page, mod } = await openNote(t, "Menu host");
  const more = page.getByRole("button", { name: "More actions" });
  const menu = page.getByRole("menu");
  const item = (name) => page.getByRole("menuitem", { name });
  const focused = (locator) => locator.evaluate((el) => el === document.activeElement);
  await more.focus();
  await page.keyboard.press("Enter");
  assert.ok(await focused(item("Format")));
  await page.keyboard.press("ArrowUp");
  assert.ok(await focused(item("Keyboard shortcuts")));
  await page.keyboard.press("ArrowDown");
  assert.ok(await focused(item("Format")));
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.ok(await focused(more));
  // An app shortcut closes the menu and still acts.
  await more.click();
  await page.keyboard.press(mod + "+Shift+e");
  await menu.waitFor({ state: "detached" });
  await page.locator("[data-layout=preview]").waitFor();
  // Format would change text that Preview hides.
  await more.click();
  assert.ok(await item("Format").isDisabled());
  await page.locator(".markdown-preview").click();
  await menu.waitFor({ state: "detached" });
  // Cancelling a replacement keeps focus in History, and a long note never
  // pushes the buttons out of a small window.
  await page.keyboard.press(mod + "+e");
  const editor = page.locator(".cm-content");
  await editor.fill("Long line\n".repeat(200));
  await page.setViewportSize({ width: 800, height: 600 });
  await page.getByPlaceholder("Note title").fill("Menu host two");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await more.click();
  await item("Version history").click();
  const dialog = page.getByRole("dialog", { name: "Version history" });
  await dialog.getByRole("navigation").getByRole("button").first().click();
  await dialog.getByRole("button", { name: "Current version" }).click();
  await dialog.getByText("Long line").first().waitFor();
  const restore = await dialog.getByRole("button", { name: "Restore as copy" }).boundingBox();
  assert.ok(restore.y + restore.height <= 600, JSON.stringify(restore));
  await dialog.getByRole("button", { name: "Replace current note" }).click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.ok(await focused(dialog.getByRole("button", { name: "Replace current note" })));
});

test("the header fits every width, and save problems get their own row", async (t) => {
  const { page, path, editor } = await openNote(t, "Narrow header");
  await page.route("**/api/sync", (route) =>
    route.fulfill({
      json: { configured: true, online: false, syncing: false, lastError: "timed out", pendingPush: 3, revision: 1 },
    }),
  );
  await page.route("**/api/notes" + path, (route) =>
    route.request().method() === "PUT" ? route.abort() : route.fallback(),
  );
  await page.locator('header button[title^="Atlas is offline"]').waitFor();
  await editor.fill("Cannot be saved");
  await page.getByText("Save failed", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Split", exact: true }).click();
  for (const width of [1400, 1024, 900, 800, 760, 700]) {
    await page.setViewportSize({ width, height: 700 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
    const outside = await page.evaluate(() => {
      const right = innerWidth;
      const row = document.querySelector("header > div");
      const buttons = [...document.querySelectorAll("header button")];
      return [
        row.scrollWidth > row.clientWidth && "row",
        ...buttons.map((b, i) => {
          const r = b.getBoundingClientRect();
          const next = buttons[i + 1]?.getBoundingClientRect();
          return (r.right > right || r.height > 34 || (next && r.right > next.left + 0.5)) && (b.title || b.innerText);
        }),
      ].filter(Boolean);
    });
    assert.deepEqual(outside, [], `at ${width}px`);
    for (const name of ["Retry", "Save as copy", "Discard"])
      assert.ok(await page.getByRole("button", { name, exact: true }).isVisible(), `${name} at ${width}px`);
  }
});

test("Trash stays read-only in Split", async (t) => {
  const { page, editor, path } = await openNote(t, "Split trash", {
    markdown: "Trashed body",
  });
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await editor.waitFor();
  await card(page, "Split trash").hover();
  await card(page, "Split trash").getByTitle("Move to trash").click();
  await page.locator("aside").getByRole("button", { name: /^Trash/ }).click();
  await card(page, "Split trash").click();
  await page.getByText(/^Deleted /).waitFor();
  await page.locator(".markdown-preview").getByText("Trashed body").waitFor();
  assert.equal(await page.locator(".cm-editor").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Split", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: /favorites/ }).count(), 0);
  assert.equal((await notes("/trash")).find((n) => "/" + n._id === path).markdown, "Trashed body");
});

// The preview renders top-level chunks separately for speed. They must
// produce the same document as rendering the whole note at once.
const tricky = [
  "# Title",
  "",
  "Intro with **bold** and `code`.",
  "",
  "- loose item",
  "",
  "  continued paragraph in the item",
  "",
  "- second item",
  "  - nested",
  "",
  "1. first",
  "",
  "2. second",
  "",
  "```js",
  "const a = 1;",
  "",
  "const b = 2;",
  "```",
  "",
  "    indented code",
  "",
  "    still code",
  "",
  "<!-- a comment",
  "",
  "spanning blank lines -->",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "> quoted",
  ">",
  "> more",
  "",
  "- [x] done",
  "- [ ] todo",
  "",
  "Setext",
  "------",
  "",
  "***",
  "",
  "~~~",
  "tilde fence",
  "",
  "~~~",
  "Last line with a [link](https://example.com).",
].join("\n");

function reference(markdown) {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeHighlight] },
      markdown,
    ),
  );
}

test("chunked preview matches a whole-document render", async (t) => {
  const withRefs = tricky + "\n\nSee [the ref][r] and a note[^1].\n\n[r]: https://example.com/r\n\n[^1]: Footnote.";
  const other = await notes("", "POST", { title: "Chunk refs", markdown: withRefs });
  // A note large enough to render as several groups of chunks.
  const section = (i) =>
    `## Part ${i}\n\nText with **bold**, \`code\` and a [link](https://example.com/${i}).\n\n` +
    `- one\n\n  more\n- two\n\n\`\`\`js\nconst v${i} = ${i};\n\nconst w = v${i} * 2;\n\`\`\`\n\n` +
    `| a | b |\n| - | - |\n| ${i} | x |\n\n> quote ${i}\n\n    indented ${i}\n\nSetext ${i}\n---`;
  const large = Array.from({ length: 300 }, (_, i) => section(i)).join("\n\n");
  assert.ok(large.length > 60_000);
  await notes("", "POST", { title: "Chunk groups", markdown: large });
  const { page } = await openNote(t, "Chunk fidelity", { markdown: tricky });
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  // Compare DOM trees rather than strings: serialization differs between
  // react-dom/server and innerHTML, and chunks omit inter-block newlines.
  const mismatch = (markdown) =>
    page
      .locator("[data-pane=preview] .markdown-preview")
      .evaluate((el, expected) => {
        const actual = el.cloneNode(true);
        const wanted = document.createElement("div");
        wanted.innerHTML = expected;
        for (const root of [actual, wanted]) {
          root.normalize();
          for (const node of [...root.childNodes]) {
            if (node.nodeType !== Node.TEXT_NODE) continue;
            node.textContent = node.textContent.trim();
            if (!node.textContent) node.remove();
          }
          // ExternalLink adds rel and passes react-markdown's node prop.
          for (const a of root.querySelectorAll("a")) {
            a.removeAttribute("node");
            a.removeAttribute("rel");
          }
        }
        const count = Math.max(actual.childNodes.length, wanted.childNodes.length);
        for (let i = 0; i < count; i++) {
          const x = actual.childNodes[i];
          const y = wanted.childNodes[i];
          if (!x || !y || !x.isEqualNode(y))
            return `#${i}: ${x?.outerHTML ?? x?.textContent} != ${y?.outerHTML ?? y?.textContent}`;
        }
        return null;
      }, reference(markdown));
  await page.locator("[data-pane=preview]").getByText("Last line").waitFor();
  assert.equal(await mismatch(tricky), null);
  await page.locator("[data-note-row]").filter({ hasText: "Chunk refs" }).first().click();
  await page.locator("[data-pane=preview]").getByText("Footnote.").waitFor();
  assert.equal(await mismatch(other.markdown), null);

  await page.locator("[data-note-row]").filter({ hasText: "Chunk groups" }).first().click();
  await page.locator("[data-pane=preview]").getByText("quote 299").waitFor();
  assert.equal(await mismatch(large), null);
});

// Informational only: record keystroke-to-frame latency on a large note in
// Edit and Split. No threshold is asserted because shared CI hardware varies.
test("typing latency on a large note (informational)", async (t) => {
  const section = (i) =>
    `## Section ${i}\n\nSome *emphasis*, **bold** text and a [link](https://example.com/${i}).\n\n` +
    `- item one\n- item two\n- item three\n\n\`\`\`js\nconst value${i} = ${i} * 2;\n\`\`\`\n\n` +
    `| a | b |\n| - | - |\n| ${i} | ${i * 2} |\n\n`;
  let body = "";
  for (let i = 0; body.length < 400_000; i++) body += section(i);
  const { page, editor, mod } = await openNote(t, "Split latency", {
    markdown: body,
  });
  page.setDefaultTimeout(30000);
  // Time from each keydown to the frame after CodeMirror applies it.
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
  const measure = async (label) => {
    await editor.focus();
    await editor.press(mod + "+Home");
    await page.evaluate(() => (window.__samples = []));
    await page.keyboard.type("x".repeat(40), { delay: 25 });
    await page.waitForFunction(() => window.__samples.length >= 40);
    const samples = (await page.evaluate(() => window.__samples)).sort(
      (a, b) => a - b,
    );
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
    const line = `${label}: ${body.length} chars, mean ${mean.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${samples.at(-1).toFixed(1)} ms`;
    t.diagnostic(line);
    console.log("[latency] " + line);
  };
  await measure("edit");
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.locator("[data-pane=preview]").getByText("Section 0").waitFor();
  await measure("split");
  await page.getByText("Saved locally", { exact: true }).waitFor();
});

// Text input that arrives after a note switch, such as a late autocorrect
// or IME commit on the title the user was typing in, must never edit the
// note switched to.
test("title input from before a note switch never lands on the next note", async (t) => {
  await notes("", "POST", { title: "Switch target", markdown: "Other body" });
  const { page } = await openNote(t, "Title race");
  const title = page.locator('[placeholder="Note title"]');
  await title.waitFor();
  const rowFor = (name) => page.locator("[data-note-row]").filter({ hasText: name }).first();
  await rowFor("Switch target").waitFor();
  // Type and switch in the same task, keeping focus on the title as a
  // keyboard shortcut or programmatic switch would, then deliver one more
  // edit to the element that had focus.
  await page.evaluate(() => {
    const input = document.querySelector('[placeholder="Note title"]');
    input.focus();
    input.select();
    document.execCommand("insertText", false, "Before switch");
    window.__oldTitle = input;
    [...document.querySelectorAll("[data-note-row]")]
      .find((el) => el.textContent.includes("Switch target"))
      .click();
  });
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Switch target",
  );
  await page.evaluate(() => {
    const input = window.__oldTitle;
    input.setRangeText("s", input.value.length, input.value.length, "end");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText" }));
  });
  await page.waitForTimeout(800);
  assert.equal(await title.inputValue(), "Switch target");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const all = await notes();
  assert.ok(all.some((n) => n.title === "Before switch"));
  assert.equal(all.find((n) => n.markdown === "Other body").title, "Switch target");
});

// The same for the Markdown editor and the tag input: each note gets its
// own editor view and tag input, so late input to the old ones goes nowhere.
test("editor and tag input from before a note switch never land on the next note", async (t) => {
  await notes("", "POST", { title: "Late target", markdown: "Target body", tags: ["kept"] });
  const { page } = await openNote(t, "Late source");
  await page.locator("[data-note-row]").filter({ hasText: "Late target" }).first().waitFor();
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typed");
  await page.locator('input[placeholder="Add tag"]').fill("pending");
  // Keep focus in the editor while switching in the same task, as a
  // keyboard or programmatic switch would.
  await page.evaluate(() => {
    const content = document.querySelector(".cm-content");
    content.focus();
    window.__old = {
      content,
      view: content.cmTile?.root?.view,
      tags: document.querySelector('input[placeholder="Add tag"]'),
    };
    [...document.querySelectorAll("[data-note-row]")]
      .find((el) => el.textContent.includes("Late target"))
      .click();
  });
  await page.waitForFunction(
    () => document.querySelector('[placeholder="Note title"]').value === "Late target",
  );
  await page.waitForFunction(() =>
    document.querySelector(".cm-content")?.textContent.includes("Target body"),
  );
  await page.evaluate(() => {
    const { content, view, tags } = window.__old;
    // A late replacement in the old editor's DOM, as autocorrect or an IME
    // commit would deliver it, and through the old view itself.
    const line = content.querySelector(".cm-line");
    line?.firstChild && (line.firstChild.textContent += "s");
    content.dispatchEvent(
      new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertReplacementText", data: "s" }),
    );
    content.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: "s" }));
    try {
      view?.dispatch({ changes: { from: view.state.doc.length, insert: " late" } });
    } catch {
      // A destroyed view may refuse the change, which is also fine.
    }
    // A late value change, commit and blur in the old tag input.
    tags.setRangeText("late", 0, tags.value.length, "end");
    tags.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText" }));
    tags.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    tags.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await page.waitForTimeout(800);
  const view = () =>
    page.evaluate(() => document.querySelector(".cm-content").cmTile.root.view.state.doc.toString());
  assert.equal(await view(), "Target body");
  await page.getByText("Saved locally", { exact: true }).waitFor();
  const all = await notes();
  const target = all.find((n) => n.title === "Late target");
  assert.equal(target.markdown, "Target body");
  assert.deepEqual(target.tags, ["kept"]);
  const source = all.find((n) => n.title === "Late source");
  assert.ok(source.markdown.startsWith("Initial body typed"), source.markdown);
});

test("without Atlas, nothing mentions sync and search needs no warning", async (t) => {
  const status = await (await fetch(base + "/api/sync")).json();
  assert.equal(status.configured, false, "the test backend has no connection string");
  const { page, mod } = await openNote(t, "Local only");
  const sync = page.locator('header button[title*="click to sync now"]');
  await sync.waitFor();
  await page.route(/\/api\/sync$/, (route) => route.fulfill({ json: status }));
  await page.reload();
  await page.locator(".cm-content").waitFor();
  await page.getByRole("tab", { name: "Related" }).click();
  await page.getByText("Related notes need Atlas, which isn’t set up.").waitFor();
  assert.equal(await sync.count(), 0);
  await page.keyboard.press(`${mod}+k`);
  await page.getByPlaceholder("Search notes", { exact: true }).fill("Local only");
  await page.getByRole("button", { name: /Why this result/ }).first().waitFor();
  assert.equal(await page.getByTestId("command-palette").getByText(/offline/i).count(), 0);
});

test("a failed related notes request says so", async (t) => {
  const { page } = await openNote(t, "Related failure");
  await page.route(/\/api\/sync$/, (route) =>
    route.fulfill({
      json: { configured: true, online: true, syncing: false, lastSyncAt: null, lastError: null, pendingPush: 0, pendingEmbeddings: 0, revision: 0 },
    }),
  );
  await page.route("**/api/semantic/related/**", (route) =>
    route.fulfill({ status: 500, json: { error: "down" } }),
  );
  await page.reload();
  await page.getByRole("tab", { name: "Related" }).click();
  await page.getByText("Couldn’t load related notes.").waitFor();
});
