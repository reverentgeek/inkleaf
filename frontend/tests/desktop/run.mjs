import { chooseAction } from "../menu.mjs";
// Launch the actual macOS binary three times on a private origin. Test code and
// the file picker substitute live only in this temporary Vite build.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { build, preview } from "vite";
import { unzipSync } from "fflate";
import { chromium } from "playwright";
import { MANIFEST_PATH, validateLibraryManifest } from "@inkleaf/library-archive";
import {
  largeNoteFixtures,
  libraryRoundTripFixtures,
} from "@inkleaf/library-archive/fixtures";

if (process.platform !== "darwin") throw new Error("Run this test on macOS");
const root = await mkdtemp(join(homedir(), "inkleaf-test-"));
const output = join(root, "draft.md");
const libraryOutput = join(root, "library.zip");
// Outside $HOME, so the capability refuses the temporary file even though
// the dialog grants the chosen path.
const outside = await mkdtemp(join(tmpdir(), "inkleaf-outside-"));
// An earlier archive the failed exports must leave byte for byte intact.
const previousArchive = Buffer.from("previous archive bytes\n");
await writeFile(libraryOutput, previousArchive);
const observed = { failedAt: -1, heldAt: -1 };
let pageMode = null;
const held = [];
async function partialSize() {
  const name = (await readdir(root)).find((n) => n.endsWith(".inkleaf-partial"));
  return name ? (await stat(join(root, name))).size : -1;
}
// Library save-dialog answers, in order, with setup for each attempt.
const destinations = [
  { path: "" }, // Cancel the dialog.
  { path: join(outside, "library.zip") },
  { path: libraryOutput, setup: () => (exportSettings.maxNotes = 1) },
  { path: libraryOutput, setup: () => (pageMode = "fail") },
  { path: libraryOutput, setup: () => (pageMode = "hold") },
  { path: join(root, "missing", "library.zip") },
  {
    path: libraryOutput,
    setup: async () =>
      assert.deepEqual(await readFile(libraryOutput), previousArchive),
  },
];
// Archive picks, in order: a path the dialog didn't grant (the read is
// refused), a sparse file over the archive limit (refused before reading),
// then the real archive.
const hugeArchive = join(root, "huge.zip");
const archives = [
  { path: libraryOutput, grant: false },
  { path: hugeArchive, grant: true },
  { path: libraryOutput, grant: true },
];
const outDir = join(root, "dist");
Object.assign(process.env, {
  SQLITE_PATH: join(root, "test.db"),
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../../backend/dist/app.js");
const { closeSqlite, getSqlite } = await import("../../../backend/dist/db/sqlite.js");
const { exportSettings } = await import(
  "../../../backend/dist/services/library-export.service.js"
);
const exportDefaults = { ...exportSettings };
const { createNote, deleteNote, getNoteById } =
  await import("../../../backend/dist/services/notes.service.js");
const host = "127.0.0.1";
let web, api, apiPort, result, phase;
// Large-note open times the webview reports in the imported phase.
const openTimes = [];
async function startApi() {
  api = app.listen(apiPort ?? 0, host);
  await once(api, "listening");
  apiPort = api.address().port;
}
async function stopApi() {
  if (!api?.listening) return;
  const closed = once(api, "close");
  api.close();
  api.closeAllConnections();
  await closed;
  closeSqlite();
}

function readArchive(bytes) {
  const entries = unzipSync(new Uint8Array(bytes));
  const manifest = JSON.parse(Buffer.from(entries[MANIFEST_PATH]).toString("utf8"));
  const valid = validateLibraryManifest(manifest);
  assert.deepEqual(valid.ok ? [] : valid.issues, []);
  assert.deepEqual(
    Object.keys(entries).sort(),
    [MANIFEST_PATH, ...manifest.notes.map((n) => n.path)].sort(),
  );
  // Each entry's length and digest describe the archived bytes.
  for (const note of manifest.notes) {
    const body = entries[note.path];
    assert.equal(note.bytes, body.length, note.path);
    assert.equal(note.sha256, createHash("sha256").update(body).digest("hex"), note.path);
  }
  return { entries, manifest };
}

// The disposable bundle's driver stops itself outside Tauri, and the browser
// build downloads instead of calling the native picker.
async function exportFromChromium(url) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(url);
    await chooseAction(page, "Export library…");
    const dialog = page.getByRole("dialog", { name: "Export library" });
    await dialog.getByRole("checkbox").check();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      dialog.getByRole("button", { name: /^Export \d+ notes$/ }).click(),
    ]);
    return await readFile(await download.path());
  } finally {
    await browser.close();
  }
}

// Each phase must finish within `timeoutMs`, and phases that report steps
// with marks also within `stallMs` of the last step.
let progress = () => {};
async function launch(name, { timeoutMs = 45000, stallMs = timeoutMs, settleMs = 0 } = {}) {
  phase = name;
  result = Promise.withResolvers();
  const child = spawn("src-tauri/target/desktop-test/debug/inkleaf", [], {
    stdio: "inherit",
  });
  const exited = once(child, "exit");
  const started = Date.now();
  let lastStep = "launch";
  let stall;
  progress = (step) => {
    lastStep = step;
    clearTimeout(stall);
    stall = setTimeout(
      () => result.reject(new Error(`Webview stalled after "${lastStep}": ${phase}`)),
      Math.min(stallMs, Math.max(0, timeoutMs - (Date.now() - started))),
    );
  };
  progress("launch");
  const timeout = setTimeout(
    () => result.reject(new Error(`Webview timed out after "${lastStep}": ${phase}`)),
    timeoutMs,
  );
  try {
    const message = await Promise.race([result.promise, exited]);
    assert.equal(message, phase, "Unexpected desktop result: " + message);
    console.log("Tauri passed:", phase);
    if (settleMs) await new Promise((r) => setTimeout(r, settleMs));
  } finally {
    clearTimeout(timeout);
    clearTimeout(stall);
    progress = () => {};
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await exited;
  }
}

try {
  await startApi();
  const note = await createNote({
    title: "Test original",
    markdown: "Initial body",
    tags: [],
    notebookId: "default",
  });
  await createNote({
    title: "Switch target",
    markdown: "",
    tags: [],
    notebookId: "default",
  });
  const driver = await readFile(new URL("drive.js", import.meta.url), "utf8");
  await build({
    envDir: false,
    logLevel: "error",
    build: { outDir },
    define: { "import.meta.env.VITE_API_URL": "window.location.origin" },
    plugins: [
      {
        name: "desktop-test",
        resolveId(id) {
          if (id === "@tauri-apps/plugin-dialog") return "\0test-picker";
        },
        load(id) {
          if (id === "\0test-picker")
            // Library answers come from the runner. Every path is granted to
            // the fs scope the way the real dialog grants a selection.
            return `export const open = async (options) => {
  if (!options?.filters?.some((f) => f.extensions.includes("zip"))) return null;
  const { path, grant } = await (await fetch("/__test/archive", { method: "POST" })).json();
  if (grant) await window.__TAURI_INTERNALS__.invoke("desktop_test_allow_file", { path });
  return path;
};
export const save = async (options) => {
  const path = options?.defaultPath?.endsWith(".zip")
    ? await (await fetch("/__test/destination", { method: "POST" })).text()
    : ${JSON.stringify(output)};
  if (!path) return null;
  await window.__TAURI_INTERNALS__.invoke("desktop_test_allow_file", { path });
  return path;
};`;
        },
        enforce: "pre",
        transformIndexHtml() {
          return [
            {
              tag: "script",
              attrs: { type: "module" },
              children: driver,
              injectTo: "body",
            },
          ];
        },
      },
    ],
  });
  // Tauri adds the CSP only to bundled assets, so send the configured policy
  // here, with hashes for the page's inline scripts as Tauri does. The API
  // shares this test origin.
  const { app: appConfig } = JSON.parse(await readFile("src-tauri/tauri.conf.json", "utf8"));
  const html = await readFile(join(outDir, "index.html"), "utf8");
  const hashes = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    ([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`,
  );
  const csp = appConfig.security.csp
    .replace("script-src 'self'", ["script-src 'self'", ...hashes].join(" "))
    .replace("connect-src", "connect-src 'self'");
  web = await preview({
    envDir: false,
    build: { outDir },
    preview: {
      host,
      port: 0,
      proxy: { "/api": "http://" + host + ":" + apiPort },
    },
    plugins: [
      {
        name: "desktop-controls",
        configurePreviewServer(server) {
          server.middlewares.use(async (req, res, next) => {
            res.setHeader("Content-Security-Policy", csp);
            if (req.url.startsWith("/api/") && !api.listening)
              return req.socket.destroy();
            // Fail or hold the second export page, after the first page's
            // bytes have reached the temporary file.
            const page = /^\/api\/library\/exports\/[0-9a-f]{32}\?cursor=(\d+)$/.exec(req.url);
            if (page && page[1] !== "0" && pageMode) {
              const size = await partialSize();
              if (pageMode === "fail") {
                pageMode = null;
                observed.failedAt = size;
                res.statusCode = 500;
                res.setHeader("Content-Type", "application/json");
                return res.end('{"error":"Injected failure"}');
              }
              observed.heldAt = size;
              held.push(req);
              return;
            }
            if (req.method !== "POST" || !req.url.startsWith("/__test/"))
              return next();
            try {
              const command = decodeURIComponent(req.url.slice(8));
              if (command === "phase") return res.end(phase);
              if (command === "archive") return res.end(JSON.stringify(archives.shift()));
              if (command.startsWith("large-saved:")) {
                const name = command.slice(12);
                const saved = getSqlite()
                  .prepare("SELECT markdown FROM notes WHERE title = ?")
                  .get(name + " edited");
                const fixture = largeNoteFixtures().find((f) => f.title === name);
                return res.end(saved?.markdown === fixture.markdown ? "ready" : "waiting");
              }
              if (command.startsWith("mark:")) {
                console.log("  webview", command.slice(5));
                progress(command.slice(5));
                const open = /^open (.+) in (\w+): (\d+) ms/.exec(command.slice(5));
                if (open) openTimes.push({ note: open[1], mode: open[2], ms: Number(open[3]) });
                return res.end("ok");
              }
              if (command === "destination") {
                Object.assign(exportSettings, exportDefaults, { pageNotes: 2 });
                pageMode = null;
                const next = destinations.shift();
                await next?.setup?.();
                return res.end(next?.path ?? "");
              }
              if (command === "destinations")
                return res.end(String(destinations.length));
              if (command === "held") return res.end(held.length ? "yes" : "no");
              if (command === "partial") return res.end(String(await partialSize()));
              if (command === "release") {
                pageMode = null;
                held.splice(0).forEach((r) => r.socket.destroy());
                return res.end("ok");
              }
              if (command === "stop") await stopApi();
              else if (command === "switched") {
                const saved = await getNoteById(note._id);
                return res.end(
                  saved.title === "Before switch" ? "ready" : "waiting",
                );
              } else if (command === "export") {
                const text = await readFile(output, "utf8").catch(() => "");
                return res.end(
                  text.includes("Edited offline") ? "ready" : "waiting",
                );
              } else result.resolve(command);
              res.end("ok");
            } catch (error) {
              result.reject(error);
              res.end();
            }
          });
        },
      },
    ],
  });
  const devUrl = "http://" + host + ":" + web.httpServer.address().port;
  console.log("Test origin", devUrl);
  const config = {
    identifier: "com.inkleaf.desktop-test",
    build: { devUrl },
    app: {
      windows: [
        // Behind every other window and unfocused, so a run never interrupts
        // whoever is using this Mac. A covered window may draw no frames.
        {
          title: "Inkleaf test",
          width: 1200,
          height: 800,
          focus: false,
          backgroundThrottling: "disabled",
          alwaysOnBottom: true,
        },
      ],
    },
  };
  execFileSync(
    "cargo",
    [
      "build",
      "--quiet",
      "--locked",
      "--features",
      "desktop-test",
      "--target-dir",
      "target/desktop-test",
    ],
    {
      cwd: "src-tauri",
      stdio: "inherit",
      env: { ...process.env, TAURI_CONFIG: JSON.stringify(config) },
    },
  );
  await launch("outage");
  assert.match(
    await readFile(output, "utf8"),
    /title: Desktop draft[\s\S]+Edited offline/,
  );
  await startApi();
  assert.equal((await getNoteById(note._id)).markdown, "Initial body");
  // WebKit writes localStorage to disk about 500 ms after a change. Killing
  // the app sooner brings the saved draft back in the next launch.
  await launch("recovery", { settleMs: 3000 });
  const saved = await getNoteById(note._id);
  assert.equal(saved.title, "Desktop draft");
  assert.equal(saved.markdown, "Edited offline");

  // Export the library natively, then from Chromium against the same
  // snapshot data, and require equivalent archives.
  for (const f of libraryRoundTripFixtures)
    await createNote({ ...f, notebookId: "default" });
  const binned = await createNote({
    title: "Binned",
    markdown: "In Trash\r\n",
    tags: [],
    notebookId: "default",
  });
  await deleteNote(binned._id);
  // The reference large notes: one fits a JSON save, the other doesn't, and
  // neither fits a one-note JSON import batch.
  for (const f of largeNoteFixtures())
    await createNote({ title: f.title, markdown: f.markdown, tags: [], notebookId: "default" });
  await launch("library");
  const native = readArchive(await readFile(libraryOutput));
  assert.deepEqual(
    (await readdir(root)).filter((name) => /partial|missing/.test(name)),
    [],
    "temporary archive left behind",
  );
  assert.deepEqual(await readdir(outside), [], "wrote outside the scope");
  // Both interrupted exports had streamed bytes into the temporary file.
  assert.ok(observed.failedAt > 0, "temporary file during failed export");
  assert.ok(observed.heldAt > 0, "temporary file during cancelled export");
  assert.equal(destinations.length, 0);
  assert.equal(native.manifest.includesTrash, true);
  assert.equal(native.manifest.notes.length, libraryRoundTripFixtures.length + 5);
  for (const f of libraryRoundTripFixtures) {
    const note = native.manifest.notes.find((n) => n.title === f.title);
    assert.deepEqual(Buffer.from(native.entries[note.path]), Buffer.from(f.markdown), f.name);
  }
  const browserArchive = readArchive(await exportFromChromium(devUrl));
  const { exportedAt: _n, ...nativeManifest } = native.manifest;
  const { exportedAt: _b, ...browserManifest } = browserArchive.manifest;
  assert.deepEqual(browserManifest, nativeManifest);
  for (const note of native.manifest.notes)
    assert.deepEqual(
      Buffer.from(browserArchive.entries[note.path]),
      Buffer.from(native.entries[note.path]),
      note.path,
    );
  console.log("Native and Chromium archives match:", native.manifest.notes.length, "notes");

  // Restore the native archive into an emptied library from the native
  // File menu, then edit and save the "Short paragraphs" note.
  getSqlite().exec("DELETE FROM notes; DELETE FROM library_import_receipts;");
  const huge = await open(hugeArchive, "w");
  await huge.truncate(400 * 1024 * 1024);
  await huge.close();
  const importStarted = Date.now();
  // Opening multi-megabyte notes in Preview is CPU-bound and slows sharply
  // when other work shares the machine, so allow each step four minutes.
  await launch("imported", { timeoutMs: 900000, stallMs: 240000 });
  assert.equal(archives.length, 0);
  console.log("Native import phase took", Date.now() - importStarted, "ms");
  // On an idle Apple silicon Mac, Preview opens these notes in about 3 s and
  // 1.5 s (34 s and 11 s with per-chunk renders) and Edit in about 0.1 s.
  // If another app, such as a window manager, asks for the page's
  // accessibility tree while "Short paragraphs" opens, WebKit walks its flat
  // list of paragraphs again and again, and Preview can take minutes.
  // The numbers are logged above. The bounds allow a busy machine, so they
  // catch hangs and gross regressions rather than small slowdowns.
  assert.equal(openTimes.length, 4, JSON.stringify(openTimes));
  for (const { note, mode, ms } of openTimes)
    assert.ok(ms < (mode === "Preview" ? 60000 : 15000), `${note} in ${mode}: ${ms} ms`);
  const restored = getSqlite().prepare("SELECT * FROM notes").all();
  assert.equal(restored.length, native.manifest.notes.length);
  for (const entry of native.manifest.notes) {
    const large = largeNoteFixtures().some((f) => f.title === entry.title);
    const r = restored.find((x) => x.title === entry.title + (large ? " edited" : ""));
    assert.ok(r, entry.title);
    assert.notEqual(r.id, entry.id, "imports allocate fresh IDs");
    assert.equal(r.deleted === 1, entry.deletedAt !== null, entry.title);
    if (!large) assert.equal(r.dirty, 1);
    const body = Buffer.from(native.entries[entry.path]).toString("utf8");
    // Internal links are remapped; compare the rest exactly.
    assert.equal(
      r.markdown.replace(/inkleaf:note\/[0-9a-f]{24}/g, "inkleaf:note/ID"),
      body.replace(/inkleaf:note\/[0-9a-f]{24}/g, "inkleaf:note/ID"),
      entry.title,
    );
  }
  console.log("Native import restored", restored.length, "notes and saved the large edit");
} finally {
  await web?.close();
  await stopApi();
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
}
