// Compares typing and saving between two builds of Inkleaf in headless
// Chromium, on the same notes and with rounds interleaved. Each build runs
// its own Express process on a temporary store, without Atlas or keys.
//
//   (cd <folder> && pnpm install --frozen-lockfile && pnpm build)
//   node frontend/scripts/benchmark-editor.mjs <folder> [<folder>] [--rounds=N]
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const roots = process.argv.slice(2).filter((a) => !a.startsWith("--")).map((p) => resolve(p));
const rounds = Number(process.argv.find((a) => a.startsWith("--rounds="))?.slice(9) ?? 5);
if (!roots.length) throw new Error("Name at least one built Inkleaf folder.");
const KEYS = 30;

const paragraph = "Soil moisture, *pruning* cuts and spring growth along the `north` fence. ".repeat(6) + "\n\n";
const NOTES = [10_000, 100_000, 4_500_000].map((bytes) => ({
  title: `Bench ${bytes / 1000} KB`,
  markdown: paragraph.repeat(Math.floor(bytes / paragraph.length)),
  // The Split preview renders the whole note, so only ordinary sizes are timed.
  split: bytes <= 100_000,
}));

const dir = mkdtempSync(join(tmpdir(), "inkleaf-editor-bench-"));
const children = [];
let browser;
const at = (values, q) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];

async function start(root, i) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  const child = spawn(process.execPath, [join(root, "backend/dist/index.js")], {
    env: {
      PATH: process.env.PATH, HOME: dir, NODE_ENV: "test", PORT: String(port), SQLITE_PATH: join(dir, `${i}.db`),
      MONGODB_URI: "", MONGODB_DB: "bench", OPENAI_API_KEY: "", VOYAGE_API_KEY: "",
    },
    stdio: "ignore",
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}/api`;
  for (let tries = 0; !(await fetch(base + "/health").then((r) => r.ok, () => false)); tries++) {
    if (tries > 200 || child.exitCode !== null) throw new Error(`The backend in ${root} didn't start.`);
    await new Promise((r) => setTimeout(r, 50));
  }
  for (const { title, markdown } of NOTES) {
    const response = await fetch(base + "/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, markdown, tags: [], notebookId: "default" }),
    });
    if (!response.ok) throw new Error(`Creating ${title}: ${response.status}`);
  }
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return { name: `${i ? "B" : "A"} (${version})`, root, port, base, results: new Map() };
}

async function openPage(build) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/"))
      return route.continue({ url: `http://127.0.0.1:${build.port}${url.pathname}${url.search}` });
    const file = url.pathname === "/" ? "/index.html" : url.pathname;
    return file === "/index.html" || file.startsWith("/assets/")
      ? route.fulfill({ path: join(build.root, "frontend/dist", file) })
      : route.abort();
  });
  page.setDefaultTimeout(8000);
  await page.goto("http://localhost:5173/");
  // From the key event to the frame that shows it.
  await page.evaluate(() => {
    window.__keys = [];
    addEventListener("keydown", () => {
      const start = performance.now();
      requestAnimationFrame(() => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => window.__keys.push(performance.now() - start);
        port2.postMessage(0);
      });
    }, true);
  });
  return page;
}

async function measure(build, page, note, mode) {
  await page.locator("[data-note-row]", { hasText: note.title }).first().click();
  await page.waitForFunction((t) => [...document.querySelectorAll("input")].some((i) => i.value === t), note.title);
  if (mode !== "Edit" || build.split) await page.getByRole("button", { name: mode, exact: true }).click();
  const editor = page.locator(".cm-content");
  await editor.click({ position: { x: 60, y: 60 } });
  await page.waitForTimeout(500);
  await page.evaluate(() => (window.__keys = []));
  const saved = () => page.waitForResponse((r) => r.request().method() === "PUT" && r.ok());
  for (let i = 0; i < KEYS - 1; i++) {
    await page.keyboard.press("abcdefgh"[i % 8]);
    await page.waitForTimeout(30);
  }
  // Let the autosave finish, then time one key through to its saved reply.
  await page.waitForTimeout(400);
  await page.getByText("Saved locally").waitFor();
  const reply = saved();
  const start = performance.now();
  await page.keyboard.press("z");
  await reply;
  await page.getByText("Saved locally").waitFor();
  const save = performance.now() - start;
  const key = `${note.title}, ${mode}`;
  const row = build.results.get(key) ?? build.results.set(key, { keys: [], saves: [] }).get(key);
  row.keys.push(...(await page.evaluate(() => window.__keys)));
  row.saves.push(save);
}

try {
  // Pages served by a route count as remote, so Chromium would block their
  // requests to Express.
  browser = await chromium.launch({ args: ["--disable-features=LocalNetworkAccessChecks"] });
  const builds = [];
  for (const [i, root] of roots.entries()) builds.push(await start(root, i));
  for (let round = 0; round <= rounds; round++)
    for (const build of round % 2 ? builds.toReversed() : builds) {
      const page = await openPage(build);
      await page.locator("[data-note-row]").first().click();
      build.split = (await page.getByRole("button", { name: "Split", exact: true }).count()) > 0;
      for (const note of NOTES)
        for (const mode of build.split && note.split ? ["Edit", "Split"] : ["Edit"])
          await measure(build, page, note, mode);
      await page.close();
      // The first round warms up both builds.
      if (round === 0) build.results.clear();
    }
  console.log(`Node ${process.version}, Chromium ${browser.version()}, ${rounds} rounds of ${KEYS} keys`);
  for (const key of new Set(builds.flatMap((b) => [...b.results.keys()])))
    for (const build of builds) {
      const row = build.results.get(key);
      if (!row) continue;
      const f = (n) => n.toFixed(1).padStart(6);
      console.log(
        `${key.padEnd(22)} ${build.name.padEnd(12)} key to paint p50 ${f(at(row.keys, 0.5))} p95 ${f(at(row.keys, 0.95))} max ${f(Math.max(...row.keys))} ms; key to saved p50 ${f(at(row.saves, 0.5))} ms`,
      );
    }
} finally {
  await browser?.close();
  for (const child of children) child.kill();
  await Promise.all(children.map((c) => c.exitCode ?? c.signalCode ?? once(c, "exit")));
  rmSync(dir, { recursive: true, force: true });
}
