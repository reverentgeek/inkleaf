import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { build } from "vite";
import { chromium } from "playwright";
import { evaluateFixtures, ORCHARD_PEARS } from "@inkleaf/note-links/fixtures";

const frontend = fileURLToPath(new URL("..", import.meta.url));

let browser;
before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
});

async function bundleForBrowser() {
  // Use the app's Vite config so resolution matches the webview build.
  const result = await build({
    root: frontend,
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    logLevel: "warn",
    publicDir: false,
    build: {
      write: false,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: {
        entry: fileURLToPath(new URL("./note-links-browser.js", import.meta.url)),
        formats: ["iife"],
        name: "inkleafNoteLinksBundle",
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output);
  const chunks = outputs.filter((o) => o.type === "chunk");
  assert.equal(chunks.length, 1);
  return chunks[0].code;
}

test("Node and Chromium produce identical note-link results", async (t) => {
  const code = await bundleForBrowser();
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setContent("<!doctype html><title>note-links</title>");
  await page.addScriptTag({ content: code });
  const inBrowser = await page.evaluate(() =>
    globalThis.inkleafNoteLinks.evaluateFixtures(),
  );
  const inNode = evaluateFixtures();
  assert.deepEqual(inBrowser, inNode);
  assert.ok(Object.keys(inNode.scans).length >= 10);
  assert.deepEqual(errors, []);
});

test("the 1.8.0 preview never hands an internal link to an external opener", () => {
  // MarkdownPreview passes an empty href through its ExternalLink handler,
  // which returns without calling open_external or window.open.
  const html = renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm] },
      `[Orchard](inkleaf:note/${ORCHARD_PEARS}) and [[Orchard]]`,
    ),
  );
  assert.equal(html, '<p><a href="">Orchard</a> and [[Orchard]]</p>');
});
