// Shared harness for the note-link browser tests: the production bundle
// against an in-memory Express, with external openers recorded.
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { fulfillApi } from "./atlas-status.mjs";

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../backend/dist/app.js");
const links = await import("../../backend/dist/services/links.service.js");

/**
 * Waits until every saved note's links are indexed. Create and link shares the
 * indexer's parser, so it waits behind a slow note that an earlier test saved.
 */
export async function indexed(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (links.getLinkIndexStatus().pending > 0) {
    if (Date.now() > deadline) throw new Error("the link index never caught up");
    await delay(100);
  }
}

export const settle = (ms = 1200) => delay(ms);

export async function startHarness() {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  // Index links the same way the running backend does.
  links.startLinkIndexer();
  const browser = await chromium.launch();
  return {
    base,
    browser,
    async close() {
      await browser.close();
      await links.stopLinkIndexer();
      server.close();
    },
  };
}

export function api(base) {
  return async function call(path, method = "GET", data, { ok = true } = {}) {
    const response = await fetch(base + "/api" + path, {
      method,
      body: data === undefined ? undefined : JSON.stringify(data),
      headers: { "Content-Type": "application/json" },
    });
    if (ok) assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
}

// Records every external open. In a browser, open_external is unavailable
// and the app falls back to window.open.
const recordOpeners = `
  window.__opened = [];
  window.open = (url) => { window.__opened.push(String(url)); return null; };
`;

/**
 * Init script that records what each worker did in `window.__workers`:
 * jobs it was sent, results it returned and errors that reached the page.
 * The app's own fallback hides a worker that failed, so tests check this instead.
 */
export const recordWorkers = `
  window.__workers = [];
  window.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options);
      const log = { url: String(url), jobs: [], results: 0, errors: [] };
      this.__log = log;
      window.__workers.push(log);
      this.addEventListener("message", ({ data }) => {
        if (data?.result !== undefined) log.results++;
      });
      this.addEventListener("error", (event) => {
        log.errors.push(event.message || "load failed");
      });
    }
    postMessage(message) {
      this.__log.jobs.push(String(message?.text).slice(0, 40));
      super.postMessage(message);
    }
  };
`;

export async function openApp(
  t,
  harness,
  { viewport = { width: 1400, height: 900 }, init, context: shared, beforeGoto } = {},
) {
  // A shared context gives several windows one localStorage.
  const context = shared ?? (await harness.browser.newContext({ viewport }));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.unrouteAll({ behavior: t.passed ? "wait" : "ignoreErrors" });
    if (shared) await page.close();
    else await context.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(8000);
  await page.addInitScript(recordOpeners);
  if (init) await page.addInitScript(init);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      const response = await route.fetch({
        url: harness.base + url.pathname + url.search,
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
  if (beforeGoto) await beforeGoto(page);
  await page.goto("http://localhost:5173/");
  const mod = (await page.evaluate(() => navigator.platform.includes("Mac")))
    ? "Meta"
    : "Control";
  return { page, mod };
}

export async function selectNote(page, title) {
  await page
    .locator("aside [data-note-row]")
    .filter({ has: page.getByText(title, { exact: true }) })
    .first()
    .click();
  await page.waitForFunction(
    (t) => document.querySelector('[placeholder="Note title"]')?.value === t,
    title,
  );
  await page.locator(".cm-content").waitFor({ state: "attached" });
}

export const editorText = (page) =>
  page.evaluate(() => {
    const view = document.querySelector(".cm-content")?.cmTile?.root?.view;
    if (view) return view.state.doc.toString();
    return [...document.querySelectorAll(".cm-content .cm-line")]
      .map((line) => line.textContent)
      .join("\n");
  });

export const opened = (page) => page.evaluate(() => window.__opened);

// Request a sync cycle that reports a new revision, so lists refetch.
let revision = 1000;
export async function pullRemote(page) {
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

/** Clicks the middle of `text` inside the editor, with optional modifier. */
export async function clickEditorText(page, text, modifier) {
  const point = await page.evaluate((needle) => {
    const root = document.querySelector(".cm-content");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    // Join text nodes per line so tokens split across spans are found.
    for (const line of root.querySelectorAll(".cm-line")) {
      const nodes = [];
      const lineWalker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let joined = "";
      for (let n = lineWalker.nextNode(); n; n = lineWalker.nextNode()) {
        nodes.push([n, joined.length]);
        joined += n.textContent;
      }
      const at = joined.indexOf(needle);
      if (at < 0) continue;
      const middle = at + Math.floor(needle.length / 2);
      const [node, offset] = nodes.filter(([, o]) => o <= middle).at(-1);
      const range = document.createRange();
      range.setStart(node, middle - offset);
      range.setEnd(node, middle - offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    void walker;
    return null;
  }, text);
  assert.ok(point, `"${text}" is not visible in the editor`);
  if (modifier) await page.keyboard.down(modifier);
  await page.mouse.click(point.x, point.y);
  if (modifier) await page.keyboard.up(modifier);
}

/** Opens the repair dialog from a problem link in the panel, then presses `action`. */
export async function repair(page, item, action) {
  await item.getByRole("button").click();
  if (action)
    await page.getByRole("dialog").getByRole("button", { name: action, exact: true }).click();
}

/** The row that creates a note from the title in the link dialog. */
export const createRow = (dialog) => dialog.getByRole("option", { name: /^Create / });

export const linkTo = (label, id) => `[${label}](inkleaf:note/${id})`;

/** Edits the editor as another input source would, outside the dialog. */
export const editInEditor = (page, from, to, insert) =>
  page.evaluate(
    ([from, to, insert]) => {
      const view = document.querySelector(".cm-content").cmTile.root.view;
      const length = view.state.doc.length;
      const at = (pos) => (pos < 0 ? length + pos + 1 : pos);
      view.dispatch({
        changes: { from: at(from), to: at(to), insert },
        userEvent: "input.type",
      });
    },
    [from, to, insert],
  );

// The `[[` picker list. CodeMirror ignores ArrowDown and Enter for 75 ms
// after each new result list (`interactionDelay`), and a list can be
// replaced while results for the latest keystroke arrive. Wait until the
// options include `labels` and have not changed for 250 ms before using
// the keyboard on them.
export async function settledCompletions(page, labels = []) {
  let last = null;
  let since = 0;
  const deadline = Date.now() + 8000;
  for (;;) {
    const state = await page.evaluate(() => {
      const list = document.querySelector(".cm-tooltip-autocomplete ul");
      if (!list) return null;
      return {
        // The rendered list element is replaced when results change.
        id: (list.__settleId ??= Math.random()),
        options: [...list.querySelectorAll("li[role=option]")].map((li) => li.textContent),
      };
    });
    const key = state && JSON.stringify(state);
    const ready =
      state && labels.every((label) => state.options.some((text) => text.includes(label)));
    if (key !== last) {
      last = key;
      since = Date.now();
    } else if (ready && Date.now() - since >= 250) {
      return state.options;
    }
    if (Date.now() > deadline)
      throw new Error(`picker options never settled: ${key ?? "closed"}`);
    await delay(50);
  }
}

/** Text of the option CodeMirror has selected. */
export const selectedCompletion = (page) =>
  page.evaluate(
    () =>
      document.querySelector(".cm-tooltip-autocomplete li[aria-selected=true]")?.textContent ??
      null,
  );

/**
 * Moves the selection with ArrowDown until the selected option includes
 * `label`, checking that every key press took effect, then accepts it with
 * Enter once the list is settled.
 */
export async function chooseCompletion(page, label) {
  const options = await settledCompletions(page, [label]);
  const target = options.findIndex((text) => text.includes(label));
  for (let i = 0; i < target; i++) {
    const before = await selectedCompletion(page);
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(
      (previous) =>
        document.querySelector(".cm-tooltip-autocomplete li[aria-selected=true]")
          ?.textContent !== previous,
      before,
    );
  }
  const selected = await selectedCompletion(page);
  assert.ok(selected?.includes(label), `selected ${selected}, wanted ${label}`);
  await settledCompletions(page, [label]);
  await page.keyboard.press("Enter");
  await page.locator(".cm-tooltip-autocomplete").waitFor({ state: "detached" });
}

/** Wait until the Links panel has checked the note and lists no problems. */
export const nothingToFix = (page) =>
  page.waitForFunction(() => {
    const panel = document.querySelector("[data-testid=links-panel]");
    return panel?.dataset.scan === "ready" && !panel.querySelector("[data-testid=attention-item]");
  });
