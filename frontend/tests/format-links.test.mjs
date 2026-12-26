import { chooseAction } from "./menu.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { parseNoteLinks, sameLinkOccurrences } from "@inkleaf/note-links";

// The editor's Format command must never add, drop or retarget a note link.
// These tests drive the real button against the production bundle.

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../backend/dist/app.js");

const APPLES = "507f1f77bcf86cd799439011";
const PEARS = "507f1f77bcf86cd799439012";
const SKIPPED = "Formatting skipped because it would change a note link.";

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

async function openNote(t, title, markdown) {
  const note = await notes("", "POST", { title, markdown });
  const path = "/" + note._id;
  const page = await browser.newPage();
  const errors = [];
  const saves = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/api/notes" + path))
      saves.push(request.postData());
  });
  t.after(async () => {
    await page.unrouteAll({ behavior: t.passed ? "wait" : "ignoreErrors" });
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(5000);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      const response = await route.fetch({ url: base + url.pathname + url.search });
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
  await page.locator("[data-note-row]").filter({ hasText: title }).click();
  const editor = page.locator(".cm-content");
  await editor.waitFor();
  const format = { click: () => chooseAction(page, "Format") };
  return { page, editor, format, path, saves };
}

// Longer than the 400 ms save debounce.
const settle = () => delay(1200);

test("Format refuses output that would bind an encoded destination", async (t) => {
  const markdown =
    `[Encoded](inkleaf:note/${APPLES.slice(0, 23)}&#49;) and ` +
    `[Orchard](inkleaf:note/${PEARS})`;
  const { page, editor, format, path, saves } = await openNote(t, "Encoded", markdown);
  const linksBefore = parseNoteLinks(markdown).map((o) => o.targetId);
  assert.deepEqual(linksBefore, [PEARS]);

  await format.click();
  await page.getByText(SKIPPED, { exact: true }).waitFor();
  await settle();
  assert.equal(await editor.innerText(), markdown);
  assert.deepEqual(saves, []);
  const saved = await notes(path);
  assert.equal(saved.markdown, markdown);
  // No new edge: the saved note still links only to Pears.
  assert.deepEqual(parseNoteLinks(saved.markdown).map((o) => o.targetId), linksBefore);
});

test("formatting a linked note keeps its links and a second pass saves nothing", async (t) => {
  const markdown = [
    "| Row | Link |",
    "|-|-|",
    `| 1 | [Orchard](inkleaf:note/${PEARS}) |`,
    `| 2 | [[Orchard]] |`,
    "",
    "```",
    `[Copy](inkleaf:note/${APPLES})`,
    "```",
  ].join("\n");
  const { page, format, path, saves } = await openNote(t, "Linked table", markdown);

  await format.click();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle();
  const formatted = (await notes(path)).markdown;
  assert.notEqual(formatted, markdown);
  assert.ok(sameLinkOccurrences(markdown, formatted));
  assert.ok(formatted.includes("```\n[Copy](inkleaf:note/" + APPLES + ")\n```"));
  assert.ok(saves.length >= 1);

  saves.length = 0;
  await format.click();
  await settle();
  assert.deepEqual(saves, []);
  assert.equal((await notes(path)).markdown, formatted);
  assert.equal(await page.getByText(SKIPPED, { exact: true }).count(), 0);
});

test("formatting collapses label whitespace without changing the link", async (t) => {
  const markdown = `See [Mr.  Smith](inkleaf:note/${PEARS}).\n\n* one`;
  const { page, format, path, saves } = await openNote(t, "Whitespace", markdown);
  await format.click();
  await page.getByText("Saved locally", { exact: true }).waitFor();
  await settle();
  const formatted = (await notes(path)).markdown;
  assert.equal(formatted, `See [Mr. Smith](inkleaf:note/${PEARS}).\n\n- one`);
  assert.deepEqual(
    parseNoteLinks(formatted).map((o) => [o.label, o.targetId]),
    [["Mr. Smith", PEARS]],
  );
  assert.ok(saves.length >= 1);
  assert.equal(await page.getByText(SKIPPED, { exact: true }).count(), 0);
});
