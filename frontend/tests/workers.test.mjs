import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";
import {
  api,
  editorText,
  linkTo,
  openApp,
  recordWorkers,
  selectNote,
  settle,
  startHarness,
} from "./links-helpers.mjs";

// The real workers, in the production bundle and the dev server. Inline work
// gives the same results, so every test also checks where the work ran.

let harness, notes;
before(async () => {
  harness = await startHarness();
  notes = api(harness.base);
});
after(() => harness?.close());

const panel = (page) => page.getByTestId("links-panel");
const workers = (page) => page.evaluate(() => window.__workers);

/** Opens the app with worker replies, warnings and inline chunks recorded. */
async function openRecorded(t, options = {}) {
  const inlineChunks = [];
  const warnings = [];
  const { page, mod } = await openApp(t, harness, {
    ...options,
    init: recordWorkers,
    beforeGoto: async (p) => {
      // The inline fallback is the only importer of these chunks.
      p.on("request", (r) => {
        const chunk = /\/assets\/((?:linkScan|formatMarkdown)-[^/]*\.js)$/.exec(r.url());
        if (chunk) inlineChunks.push(chunk[1]);
      });
      p.on("console", (m) => {
        if (m.type() === "warning") warnings.push(m.text());
      });
      await options.beforeGoto?.(p);
    },
  });
  return { page, mod, inlineChunks, warnings };
}

async function assertRanInWorker({ page, inlineChunks, warnings }, name) {
  const used = (await workers(page)).filter((w) => w.url.includes(name));
  assert.ok(used.length > 0, `${name} was never created`);
  assert.deepEqual(used.flatMap((w) => w.errors), [], `${name} failed`);
  assert.ok(
    used.some((w) => w.results > 0),
    `${name} returned no result`,
  );
  assert.deepEqual(inlineChunks, [], "work ran inline on the main thread");
  assert.deepEqual(warnings, []);
}

async function exportArchive(page) {
  await page.getByRole("button", { name: "Export library" }).click();
  const dialog = page.getByRole("dialog", { name: "Export library" });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dialog.getByRole("button", { name: /^Export \d+ notes?$/ }).click(),
  ]);
  const bytes = await readFile(await download.path());
  await dialog.getByRole("button", { name: "Done" }).click();
  return bytes;
}

async function chooseArchive(page, buffer) {
  await page.getByRole("button", { name: "Import library" }).click();
  const dialog = page.getByRole("dialog", { name: "Import library" });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  await chooser.setFiles({ name: "library.zip", mimeType: "application/zip", buffer });
  await dialog.locator("[data-import-summary]").waitFor();
  return dialog;
}

test("the Links panel scans in the worker", async (t) => {
  const target = await notes("/notes", "POST", { title: "Linden", markdown: "" });
  await notes("/notes", "POST", {
    title: "Panel host",
    markdown: `Tea &amp; ${linkTo("Linden &copy; tree", target._id)} and [[Nowhere]].`,
  });
  const app = await openRecorded(t);
  await selectNote(app.page, "Panel host");
  await panel(app.page).getByTestId("attention-item").waitFor();
  await panel(app.page).getByText("Linden © tree").first().waitFor();
  await assertRanInWorker(app, "scanWorker");
});

test("library import scans in the worker", async (t) => {
  const target = await notes("/notes", "POST", { title: "Archive target", markdown: "" });
  await notes("/notes", "POST", {
    title: "Archive host",
    markdown: `See ${linkTo("target", target._id)}.`,
  });
  const app = await openRecorded(t);
  // No note is open, so the Links panel has not scanned anything.
  const bytes = await exportArchive(app.page);
  assert.deepEqual(await workers(app.page), []);
  await chooseArchive(app.page, bytes);
  await assertRanInWorker(app, "scanWorker");
});

/** Pick an archive in the open or closed import dialog without waiting for the review. */
async function pickArchive(page, buffer) {
  const dialog = page.getByRole("dialog", { name: "Import library" });
  if (!(await dialog.isVisible()))
    await page.getByRole("button", { name: "Import library" }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  await chooser.setFiles({ name: "library.zip", mimeType: "application/zip", buffer });
  return dialog;
}

async function deleteNote(id) {
  await notes(`/notes/${id}`, "DELETE");
  await notes(`/notes/${id}/permanent`, "DELETE");
}

test("cancelling an import stops its running scan, so the next import isn't delayed", async (t) => {
  await notes("/notes", "POST", {
    title: "Quick linked",
    markdown: `See ${linkTo("one", "a".repeat(24))}.`,
  });
  const app = await openRecorded(t);
  const { page } = app;
  const quick = await exportArchive(page);
  // Emphasis is quadratic in micromark: this scan takes far longer than the test allows.
  const slow = await notes("/notes", "POST", {
    title: "Slow linked",
    markdown: `${linkTo("one", "a".repeat(24))}\n\n${"*a_ ".repeat(50_000)}`,
  });
  await page.reload();
  const archive = await exportArchive(page);
  await deleteNote(slow._id);

  const dialog = await pickArchive(page, archive);
  // The slow note's scan is running once its text was posted and the worker had time to start.
  await page.waitForFunction(() =>
    window.__workers.some((w) => w.jobs.length > w.results && w.results > 0),
  );
  await page.waitForTimeout(300);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByText("Import cancelled. Nothing was imported.").waitFor({ timeout: 1000 });
  await pickArchive(page, quick);
  await dialog.locator("[data-import-summary]").waitFor({ timeout: 4000 });
  assert.equal(await dialog.locator("[data-import-rejected]").count(), 0);
  assert.deepEqual(app.inlineChunks, []);
});

test("a second import tries a scan worker that failed to load again", async (t) => {
  const long = await notes("/notes", "POST", {
    title: "Long linked",
    markdown: `${linkTo("one", "a".repeat(24))}\n\n${LONG}`,
  });
  const app = await openRecorded(t, {
    beforeGoto: (p) =>
      p.route(/\/assets\/scanWorker-.*\.js$/, (route) => route.abort(), { times: 1 }),
  });
  const { page } = app;
  const bytes = await exportArchive(page);
  await deleteNote(long._id);
  const dialog = await pickArchive(page, bytes);
  await dialog.locator("[data-import-rejected]").getByText("1 note can’t be imported").waitFor();
  // The reason doesn't blame the note, and says that trying again may work.
  await dialog.getByText(/links that couldn’t be checked because the link checker didn’t start/).waitFor();
  assert.equal(await dialog.getByText("in time").count(), 0);

  // At once, well inside the wait after a failed load.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await pickArchive(page, bytes);
  await page.waitForFunction(() => window.__workers.some((w) => w.results > 0));
  await dialog.locator("[data-import-summary]").waitFor();
  assert.equal(await dialog.locator("[data-import-rejected]").count(), 0);
});

test("an import doesn't blame a note when the link checker breaks", async (t) => {
  const note = await notes("/notes", "POST", {
    title: "Innocent",
    markdown: `See ${linkTo("one", "a".repeat(24))}.`,
  });
  const crash = `self.onmessage = ({ data: { id } }) => {
    self.postMessage({ id, started: true });
    throw new Error("broken scan");
  };`;
  const app = await openRecorded(t, {
    beforeGoto: async (p) => {
      // The first worker crashes. Later, neither the worker nor the inline code loads.
      await p.route(/\/assets\/linkScan-.*\.js$/, (route) => route.abort());
      await p.route(/\/assets\/scanWorker-.*\.js$/, (route) => route.abort());
      await p.route(
        /\/assets\/scanWorker-.*\.js$/,
        (route) => route.fulfill({ contentType: "text/javascript", body: crash }),
        { times: 1 },
      );
    },
  });
  const { page } = app;
  const bytes = await exportArchive(page);
  await deleteNote(note._id);
  for (const reason of ["stopped", "didn’t start"]) {
    const dialog = await pickArchive(page, bytes);
    // Other tests' linked notes are in the archive too, and the crash hits the first.
    await dialog
      .getByText(`has links that couldn’t be checked because the link checker ${reason}.`)
      .first()
      .waitFor();
    assert.equal(await dialog.getByText("too complex").count(), 0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
});

test("Format runs in the worker", async (t) => {
  const target = await notes("/notes", "POST", { title: "Format target", markdown: "" });
  await notes("/notes", "POST", {
    title: "Format host",
    markdown: `#  Title\n\n*  ${linkTo("item", target._id)}`,
  });
  const app = await openRecorded(t);
  await selectNote(app.page, "Format host");
  await app.page.locator(".cm-content").click();
  await app.page.keyboard.press(`${app.mod}+Shift+f`);
  await app.page.waitForFunction(() =>
    document.querySelector(".cm-content").textContent.startsWith("# Title"),
  );
  assert.equal(await editorText(app.page), `# Title\n\n- ${linkTo("item", target._id)}`);
  await assertRanInWorker(app, "formatWorker");
});

// The dev server, for checking it and for calling workerClient.ts directly.
// A private cache keeps it apart from a running `pnpm dev`.
let dev;
async function openDev(t, beforeGoto) {
  dev ??= (async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "inkleaf-vite-"));
    const server = await createServer({
      root: fileURLToPath(new URL("..", import.meta.url)),
      cacheDir,
      envDir: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    });
    await server.listen();
    return { server, cacheDir };
  })();
  const { server } = await dev;
  const page = await harness.browser.newPage();
  t.after(() => page.close());
  await page.addInitScript(recordWorkers);
  await page.route(/^http:\/\/localhost:3001\//, (route) => route.abort());
  await beforeGoto?.(page);
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`);
  return page;
}
after(async () => {
  if (!dev) return;
  const { server, cacheDir } = await dev;
  await server.close();
  await rm(cacheDir, { recursive: true, force: true });
});

test("the workers load from the dev server", async (t) => {
  const page = await openDev(t);
  for (const [name, text, check] of [
    ["scanWorker", "Tea &amp; [[Fig]]", (r) => r.tokens.length === 1],
    ["formatWorker", "#  Title", (r) => r.formatted === "# Title"],
  ]) {
    // Vite may still be optimizing a dependency it just found, which fails
    // the first load, so allow a few attempts.
    let reply;
    for (let attempt = 0; attempt < 5 && !reply?.result; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000));
      reply = await page
        .evaluate(
          ([url, text]) =>
            new Promise((resolve) => {
              const worker = new Worker(url, { type: "module" });
              const done = (value) => {
                worker.terminate();
                resolve(value);
              };
              setTimeout(() => done({ error: "timeout" }), 10000);
              worker.onerror = (event) => done({ error: event.message || "load failed" });
              worker.onmessage = ({ data }) => {
                if (!data.started) done(data);
              };
              worker.postMessage({ id: 1, text });
            }),
          [`/src/workers/${name}.ts?worker_file&type=module`, text],
        )
        .catch((error) => ({ error: error.message }));
    }
    assert.ok(reply.result && check(reply.result), `${name}: ${JSON.stringify(reply)}`);
  }
});

test("no worker chunk refers to the DOM", async () => {
  const assets = new URL("../dist/assets/", import.meta.url);
  const chunks = (await readdir(assets)).filter((n) => /^(scan|format)Worker-.*\.js$/.test(n));
  assert.equal(chunks.length, 2, chunks.join());
  for (const name of chunks) {
    const code = await readFile(new URL(name, assets), "utf8");
    // `ok` keeps the bundle out of the failure message.
    const found = /.{0,40}\bdocument\.(createElement|querySelector|body|head)\b/.exec(code);
    assert.ok(!found, `${name}: ${found?.[0]}`);
  }
});

const FALLBACK = /worker could not load/;
const blockWorkers = (p) => p.route(/\/assets\/\w+Worker-.*\.js$/, (route) => route.abort());
// Over INLINE_SCAN_MAX_UNITS in workerClient.ts.
const LONG = "orchard walnut linden\n\n".repeat(500);

test("without a worker, short notes are scanned inline with a console warning", async (t) => {
  await notes("/notes", "POST", { title: "Blocked short", markdown: "One [[Nowhere]]." });
  const app = await openRecorded(t, { beforeGoto: blockWorkers });
  await selectNote(app.page, "Blocked short");
  await panel(app.page).getByTestId("attention-item").waitFor();
  const used = await workers(app.page);
  assert.equal(used.length, 1);
  assert.equal(used[0].results, 0);
  assert.equal(app.inlineChunks.length, 1);
  assert.equal(app.warnings.filter((w) => FALLBACK.test(w)).length, 1, app.warnings.join("\n"));
});

test("without a worker, long notes are not scanned, formatted or imported", async (t) => {
  const markdown = `#  Long\n\n[[Nowhere]] ${linkTo("self", "a".repeat(24))}\n\n${LONG}`;
  await notes("/notes", "POST", { title: "Blocked long", markdown });
  const app = await openRecorded(t, { beforeGoto: blockWorkers });
  const { page } = app;
  const bytes = await exportArchive(page);
  await selectNote(page, "Blocked long");
  await panel(page).getByText("Couldn’t check the links in this note.").waitFor();
  assert.equal(await panel(page).getByTestId("attention-item").count(), 0);
  await page.locator(".cm-content").click();
  await page.keyboard.press(`${app.mod}+Shift+f`);
  await page.getByText("Formatting couldn’t run. The note is unchanged. Try again.").waitFor();
  assert.equal(await editorText(page), markdown);
  assert.deepEqual(app.inlineChunks, [], "long text ran inline");

  // Import says which note it leaves out. Other linked notes still import.
  const dialog = await chooseArchive(page, bytes);
  await dialog.locator("[data-import-rejected]").getByText("1 note can’t be imported").waitFor();
  assert.equal(app.warnings.filter((w) => FALLBACK.test(w)).length, 3, app.warnings.join("\n"));
});

test("text that breaks a loaded worker is not retried on the main thread", async (t) => {
  await notes("/notes", "POST", { title: "Breaks once", markdown: "One [[Nowhere]]." });
  const app = await openRecorded(t, {
    beforeGoto: (p) =>
      p.route(/\/assets\/scanWorker-.*\.js$/, (route) =>
        route.fulfill({
          contentType: "text/javascript",
          body: `self.onmessage = ({ data: { id } }) => {
            self.postMessage({ id, started: true });
            throw new Error("broken scan");
          };`,
        }),
      ),
  });
  const { page } = app;
  await selectNote(page, "Breaks once");
  await panel(page).getByText("Couldn’t check the links in this note.").waitFor();
  await page.locator(".cm-content").click();
  await page.keyboard.type("x");
  // The next scan starts a new worker instead of giving up on workers.
  await page.waitForFunction(() => window.__workers.length === 2);
  assert.deepEqual(app.inlineChunks, []);
  assert.ok(app.warnings.some((w) => /link scan worker stopped/.test(w)), app.warnings.join("\n"));
});

// Requests that never finish, so the worker neither loads nor fails.
// Release them at the end of the test, or its cleanup waits for them.
async function hangWorkers(p) {
  const held = [];
  await p.route(/\/assets\/\w+Worker-.*\.js$/, (route) => void held.push(route));
  return () => Promise.all(held.map((route) => route.abort().catch(() => {})));
}
const createdWorker = (page, name) =>
  page.waitForFunction((n) => window.__workers.some((w) => w.url.includes(n)), name);

test("a worker that never loads is given up on in every channel", async (t) => {
  const target = await notes("/notes", "POST", { title: "Hung target", markdown: "" });
  await notes("/notes", "POST", {
    title: "Hung load",
    markdown: `#  One [[Nowhere]] ${linkTo("target", target._id)}.`,
  });
  let release;
  const app = await openRecorded(t, {
    beforeGoto: async (p) => {
      await p.clock.install();
      release = await hangWorkers(p);
    },
  });
  const { page } = app;
  const bytes = await exportArchive(page);

  await selectNote(page, "Hung load");
  await createdWorker(page, "scanWorker");
  await panel(page).getByText("Checking links…").first().waitFor();
  await page.clock.fastForward(16_000);
  await panel(page).getByTestId("attention-item").waitFor();

  // A second Format queued behind the first doesn't wait for its own limit.
  await page.locator(".cm-content").click();
  await page.keyboard.press(`${app.mod}+Shift+f`);
  await page.keyboard.press(`${app.mod}+Shift+f`);
  await createdWorker(page, "formatWorker");
  await page.clock.fastForward(16_000);
  await page.getByText("Formatting couldn’t run. The note is unchanged. Try again.").waitFor();
  const formats = (await workers(page)).filter((w) => w.url.includes("formatWorker"));
  assert.deepEqual(formats.map((w) => w.jobs.length), [1]);

  const before = (await workers(page)).length;
  await page.getByRole("button", { name: "Import library" }).click();
  const dialog = page.getByRole("dialog", { name: "Import library" });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByRole("button", { name: "Choose archive…" }).click(),
  ]);
  await chooser.setFiles({ name: "library.zip", mimeType: "application/zip", buffer: bytes });
  await page.waitForFunction((n) => window.__workers.length > n, before);
  await page.clock.fastForward(16_000);
  await dialog.locator("[data-import-summary]").waitFor();
  assert.equal(app.warnings.filter((w) => FALLBACK.test(w)).length, 3, app.warnings.join("\n"));
  await release();
});

test("one failed load doesn't disable the worker", async (t) => {
  await notes("/notes", "POST", { title: "Recovers", markdown: `#  One\n\n[[Nowhere]]\n\n${LONG}` });
  const app = await openRecorded(t, {
    beforeGoto: async (p) => {
      await p.clock.install();
      for (const name of ["scan", "format"])
        await p.route(new RegExp(`/assets/${name}Worker-.*\\.js$`), (route) => route.abort(), {
          times: 1,
        });
    },
  });
  const { page } = app;
  await selectNote(page, "Recovers");
  await panel(page).getByText("Couldn’t check the links in this note.").waitFor();
  // An edit inside the wait doesn't try again; one after it does.
  await page.locator(".cm-content").click();
  await page.keyboard.type("x");
  await page.clock.runFor(1000);
  assert.equal((await workers(page)).length, 1);
  await page.clock.fastForward(5_000);
  await page.keyboard.type("y");
  await panel(page).getByTestId("attention-item").waitFor();
  // Pressing Format again retries at once.
  await page.keyboard.press(`${app.mod}+Shift+f`);
  await page.getByText("Formatting couldn’t run. The note is unchanged. Try again.").waitFor();
  await page.keyboard.press(`${app.mod}+Shift+f`);
  await page.waitForFunction(() =>
    window.__workers.some((w) => w.url.includes("formatWorker") && w.results === 1),
  );
  assert.deepEqual(app.inlineChunks, []);
});

const longestStall = `
  window.__stall = { last: performance.now(), longest: 0 };
  setInterval(() => {
    const now = performance.now();
    __stall.longest = Math.max(__stall.longest, now - __stall.last);
    __stall.last = now;
  }, 5);
`;

test("without a worker, hostile text can't freeze the page", async (t) => {
  // Emphasis is the slowest known scan and unclosed brackets the slowest
  // known format, both quadratic. The longer notes are over the limit.
  const lead = "[[Nowhere]]\n\n";
  for (const [title, unit, length] of [
    ["Stars short", "*a_ ", 9_900],
    ["Stars long", "*a_ ", 49_000],
    ["Brackets short", "[[", 9_900],
    ["Brackets long", "[[", 49_000],
  ])
    await notes("/notes", "POST", { title, markdown: lead + unit.repeat(length / unit.length) });
  await notes("/notes", "POST", { title: "Between stalls", markdown: "No links." });
  const app = await openRecorded(t, { beforeGoto: blockWorkers });
  const { page } = app;
  page.setDefaultTimeout(30000);
  await page.evaluate(longestStall);
  const formatFailure = page.getByText("Formatting couldn’t run.");
  const measure = async (title) => {
    // Leave the note first, so opening it scans it again.
    await selectNote(page, "Between stalls");
    await panel(page).getByTestId("attention-item").first().waitFor({ state: "detached" });
    // The scan can start as soon as the note opens, so measure from before that.
    await page.evaluate(() => (__stall.longest = 0));
    await selectNote(page, title);
    const settled = title.endsWith("long")
      ? panel(page).getByText("Couldn’t check the links in this note.")
      : panel(page).getByTestId("attention-item").first();
    await settled.waitFor();
    await page.locator(".cm-content").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press(`${app.mod}+Shift+f`);
    await formatFailure.waitFor();
    const stall = Math.round(await page.evaluate(() => __stall.longest));
    // Close the message, or the next measurement would take it for its own.
    await page.getByRole("button", { name: "Dismiss" }).click();
    await formatFailure.waitFor({ state: "detached" });
    return stall;
  };
  for (const title of ["Stars short", "Stars long", "Brackets short", "Brackets long"]) {
    // A busy computer can stall the page for a moment. Text that freezes it
    // does so every time, so only a stall that repeats is a failure.
    const stalls = [];
    do stalls.push(await measure(title));
    while (stalls.at(-1) >= 1000 && stalls.length < 3);
    t.diagnostic(`${title}: ${stalls.join(", ")} ms`);
    assert.ok(stalls.at(-1) < 1000, `${title} stalled the page every time: ${stalls.join(", ")} ms`);
  }
});

const CLIENT = "/src/lib/workerClient.ts";
const SCAN_SOURCE = /\/src\/workers\/scanWorker\.ts/;

test("aborting an import scan drops queued jobs and stops a running one", async (t) => {
  const page = await openDev(t, (p) =>
    p.route(SCAN_SOURCE, (route) =>
      route.fulfill({
        contentType: "text/javascript",
        // Only terminating the worker ends "hang".
        body: `self.onmessage = ({ data: { id, text } }) => {
          self.postMessage({ id, started: true });
          if (text === "hang") for (;;) {}
          self.postMessage({ id, result: { tokens: [{ kind: "bound", targetId: text }] } });
        };`,
      }),
    ),
  );
  const result = await page.evaluate(async (client) => {
    const { scanImportTargets } = await import(client);
    const outcome = (promise) => promise.then((v) => v, (error) => error.name);
    const aborted = new AbortController();
    aborted.abort();
    const early = await outcome(scanImportTargets("early", { signal: aborted.signal }));
    // Warm up, so that "hang" is running when it is aborted.
    await scanImportTargets("warm");
    const running = new AbortController();
    const queued = new AbortController();
    const hang = outcome(scanImportTargets("hang", { signal: running.signal }));
    const dropped = outcome(scanImportTargets("dropped", { signal: queued.signal }));
    const next = outcome(scanImportTargets("next"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = performance.now();
    queued.abort();
    const droppedOutcome = await dropped;
    running.abort();
    const hangOutcome = await hang;
    const ms = performance.now() - started;
    return { early, dropped: droppedOutcome, hang: hangOutcome, ms, next: await next };
  }, CLIENT);
  assert.ok(result.ms < 200, `aborting took ${result.ms} ms`);
  delete result.ms;
  assert.deepEqual(result, {
    early: "AbortError",
    dropped: "AbortError",
    hang: "AbortError",
    next: ["next"],
  });
  const jobs = (await workers(page)).filter((w) => w.url.includes("scanWorker")).map((w) => w.jobs);
  assert.deepEqual(jobs, [["warm", "hang"], ["next"]]);
});

test("a worker that keeps failing is retried ever less often, with one warning", async (t) => {
  let blocked = true;
  const warnings = [];
  const page = await openDev(t, async (p) => {
    p.on("console", (m) => {
      if (FALLBACK.test(m.text())) warnings.push(m.text());
    });
    await p.clock.install();
    await p.route(SCAN_SOURCE, (route) => (blocked ? route.abort() : route.fallback()));
  });
  const scan = (retry = false) =>
    page.evaluate(
      async ([client, long, retry]) => {
        const c = await import(client);
        if (retry) c.retryImportScanWorker();
        const outcome = await c.scanImportTargets(long).then(
          () => "scanned",
          (e) =>
            e instanceof c.WorkerUnavailable && !(e instanceof c.WorkerTimeout)
              ? "unavailable"
              : String(e),
        );
        return [outcome, window.__workers.length];
      },
      [CLIENT, `[[Nowhere]]\n\n${LONG}`, retry],
    );
  assert.deepEqual(await scan(), ["unavailable", 1]);
  assert.deepEqual(await scan(), ["unavailable", 1]);
  await page.clock.fastForward(5_500);
  assert.deepEqual(await scan(), ["unavailable", 2]);
  // The second wait is twice as long.
  await page.clock.fastForward(5_500);
  assert.deepEqual(await scan(), ["unavailable", 2]);
  await page.clock.fastForward(5_500);
  assert.deepEqual(await scan(), ["unavailable", 3]);
  assert.equal(warnings.length, 1);
  // A new import doesn't wait.
  blocked = false;
  assert.deepEqual(await scan(true), ["scanned", 4]);

  // The success reset the wait. Replace the worker by aborting a scan, and
  // let its successor fail: the next try is 5 s later again, not 20 s.
  await page.evaluate(async (client) => {
    const { scanImportTargets } = await import(client);
    const abort = new AbortController();
    const scan = scanImportTargets("x", { signal: abort.signal }).catch(() => {});
    abort.abort();
    await scan;
  }, CLIENT);
  blocked = true;
  assert.deepEqual(await scan(), ["unavailable", 5]);
  await page.clock.fastForward(5_500);
  assert.deepEqual(await scan(), ["unavailable", 6]);
});

// A worker that reports each step only when the page tells it to.
const steppedWorker = (p) =>
  p.route(SCAN_SOURCE, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `const jobs = [];
        self.onmessage = ({ data }) => jobs.push(data.id);
        new BroadcastChannel("steps").onmessage = ({ data }) => {
          const id = jobs[0];
          self.postMessage(
            data === "start"
              ? { id, started: true }
              : { id, result: { tokens: [{ kind: "bound", targetId: "from-worker" }] } },
          );
        };
        new BroadcastChannel("steps-ready").postMessage(1);`,
    }),
  );

// Opens the dev page on a stopped clock with one scan sent to that worker.
async function startSteppedScan(t) {
  const warnings = [];
  const page = await openDev(t, async (p) => {
    p.on("console", (m) => {
      if (/worker (could not load|stopped)/.test(m.text())) warnings.push(m.text());
    });
    await p.clock.install({ time: 0 });
    await steppedWorker(p);
  });
  await page.clock.pauseAt(60_000);
  await page.evaluate(async (client) => {
    const { scanImportTargets } = await import(client);
    const ready = new Promise((resolve) => {
      new BroadcastChannel("steps-ready").onmessage = resolve;
    });
    const Recorded = window.Worker;
    window.Worker = class extends Recorded {
      constructor(...args) {
        super(...args);
        window.__steppedWorker = this;
        window.__terminated = false;
      }
      terminate() {
        window.__terminated = true;
        super.terminate();
      }
    };
    window.__steps = new BroadcastChannel("steps");
    window.__scan = scanImportTargets("text").catch((error) => error.message);
    await ready;
  }, CLIENT);
  return {
    page,
    // Resolves once the page has handled the worker's message.
    async step(name) {
      // A worker the client gave up on would never answer.
      assert.equal(await page.evaluate(() => window.__terminated), false, "worker terminated");
      await page.evaluate(
        (name) =>
          new Promise((resolve) => {
            window.__steppedWorker.addEventListener("message", () => resolve(), { once: true });
            window.__steps.postMessage(name);
          }),
        name,
      );
    },
    async assertFromWorker() {
      assert.deepEqual(await page.evaluate(() => window.__scan), ["from-worker"]);
      assert.equal((await workers(page)).length, 1);
      assert.deepEqual(warnings, []);
    },
  };
}

test("a long scan is not mistaken for a worker that never loaded", async (t) => {
  const { page, step, assertFromWorker } = await startSteppedScan(t);
  await step("start");
  await page.clock.runFor(16_000);
  await step("finish");
  await assertFromWorker();
});

test("a first reply just after the load limit still counts", async (t) => {
  const { page, step, assertFromWorker } = await startSteppedScan(t);
  // As after a busy page: the limit has passed and the reply is waiting.
  await page.clock.runFor(15_100);
  await step("start");
  await page.clock.runFor(1_000);
  await step("finish");
  await assertFromWorker();
});

// Opens a note whose first Format fails, with the clock stopped, since toasts
// otherwise leave by themselves after 6 s.
async function failFormatOnce(t, title) {
  await notes("/notes", "POST", { title, markdown: "#  Title" });
  const { page, mod } = await openRecorded(t, {
    beforeGoto: async (p) => {
      await p.clock.install({ time: 0 });
      await p.route(/\/assets\/formatWorker-.*\.js$/, (route) => route.abort(), { times: 1 });
    },
  });
  await selectNote(page, title);
  await page.clock.pauseAt(60_000);
  const format = async () => {
    await page.locator(".cm-content").click();
    await page.keyboard.press(`${mod}+Shift+f`);
  };
  const failure = page.getByText("Formatting couldn’t run.");
  await format();
  await failure.waitFor();
  return {
    page,
    failure,
    async formatAgain() {
      await format();
      await page
        .locator(".cm-line")
        .getByText("# Title", { exact: true })
        .waitFor();
    },
  };
}

test("a successful Format removes the toast from a failed one", async (t) => {
  const { failure, formatAgain } = await failFormatOnce(t, "Toast host");
  await formatAgain();
  await failure.waitFor({ state: "detached" });
});

test("a successful Format keeps an unrelated toast", async (t) => {
  await notes("/notes", "POST", { title: "Toast other", markdown: "" });
  const { page, failure, formatAgain } = await failFormatOnce(t, "Toast keeper");
  const row = page.locator("aside [data-note-row]").filter({ hasText: "Toast other" });
  await row.hover();
  await row.getByTitle("Move to trash").click();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await undo.waitFor();
  assert.equal(await failure.count(), 0);
  await formatAgain();
  // Give a wrong dismissal time to render.
  await settle(200);
  assert.equal(await undo.count(), 1);
});

test("without a worker, only the newest waiting Links panel scan runs", async (t) => {
  const page = await openDev(t, (p) => p.route(SCAN_SOURCE, (route) => route.abort()));
  const outcomes = await page.evaluate(async (client) => {
    const c = await import(client);
    const scan = (text) =>
      c.scanInWorker(text).then(
        (r) => r.tokens[0].label,
        (e) => (e instanceof c.WorkerSuperseded ? "superseded" : String(e)),
      );
    const first = await scan("[[Zero]]");
    return [first, ...(await Promise.all(["One", "Two", "Three"].map((n) => scan(`[[${n}]]`))))];
  }, CLIENT);
  assert.deepEqual(outcomes, ["Zero", "superseded", "superseded", "Three"]);
});

test("a reply that can't be read ends the job and replaces the worker", async (t) => {
  const page = await openDev(t, (p) =>
    p.route(SCAN_SOURCE, (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `self.onmessage = ({ data: { id, text } }) => {
          if (text !== "lost") self.postMessage({ id, result: { tokens: [] } });
        };`,
      }),
    ),
  );
  const outcomes = await page.evaluate(async (client) => {
    const { scanImportTargets } = await import(client);
    const Recorded = window.Worker;
    let latest;
    window.Worker = class extends Recorded {
      constructor(...args) {
        super(...args);
        latest = this;
      }
    };
    const outcome = (promise) => promise.then((v) => v, (error) => error.message);
    const lost = outcome(scanImportTargets("lost"));
    latest.dispatchEvent(new MessageEvent("messageerror"));
    return [await lost, await outcome(scanImportTargets("next")), window.__workers.length];
  }, CLIENT);
  assert.deepEqual(outcomes, ["worker stopped", [], 2]);
});

test("a late message from a replaced worker doesn't affect the new one", async (t) => {
  const page = await openDev(t, (p) => p.route(SCAN_SOURCE, (route) => route.abort()));
  const outcome = await page.evaluate(async (client) => {
    const { scanImportTargets } = await import(client);
    const Recorded = window.Worker;
    const created = [];
    window.Worker = class extends Recorded {
      constructor(...args) {
        super(...args);
        created.push(this);
      }
    };
    const abort = new AbortController();
    const first = scanImportTargets("first", { signal: abort.signal }).catch(() => {});
    abort.abort();
    await first;
    // The new worker fails to load. If the old one's message marked it as
    // loaded, that would look like a crash and reject the job.
    const next = scanImportTargets("next");
    created[0].dispatchEvent(new MessageEvent("message", { data: { id: 1, started: true } }));
    return [await next.catch((error) => error.message), created.length];
  }, CLIENT);
  assert.deepEqual(outcome, [[], 2]);
});

// The page used to decode entities through the DOM. It now shares the
// workers' table, so check every entity against what the DOM gives.
test("Preview decodes every named entity as the DOM does", async (t) => {
  let from = createRequire(import.meta.url);
  for (const name of [
    "@inkleaf/note-links",
    "mdast-util-from-markdown",
    "decode-named-character-reference",
  ])
    from = createRequire(from.resolve(name));
  const { characterEntities } = await import(pathToFileURL(from.resolve("character-entities")));
  const names = Object.keys(characterEntities);
  assert.ok(names.length > 2000);
  names.push("notit", "ampx", "AMPx", "copyx", "Amp", "nosuchname", "constructor");
  const host = await notes("/notes", "POST", {
    title: "Entities",
    markdown: names.map((name) => `x&${name};x`).join("\n\n"),
  });
  const { page } = await openApp(t, harness);
  page.setDefaultTimeout(30000);
  await selectNote(page, host.title);
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.waitForFunction(
    (count) => document.querySelectorAll(".markdown-preview p").length === count,
    names.length,
  );
  const wrong = await page.evaluate((names) => {
    const probe = document.createElement("i");
    const paragraphs = [...document.querySelectorAll(".markdown-preview p")];
    return names.filter((name, i) => {
      // decode-named-character-reference's index.dom.js: a remaining
      // semicolon means that only a prefix matched.
      probe.innerHTML = `&${name};`;
      const text = probe.textContent;
      const partial = text.endsWith(";") && name !== "semi";
      return paragraphs[i].textContent !== `x${partial ? `&${name};` : text}x`;
    });
  }, names);
  assert.deepEqual(wrong, []);
});
