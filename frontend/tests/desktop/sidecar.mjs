// Build the standalone macOS app, signed ad hoc with the hardened runtime,
// and check that it runs its own backend: start, crash, quit, relaunch, a
// second copy, a forced kill and a failed start.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  console.log("Skipped the sidecar test: standalone builds need an Apple silicon Mac");
  process.exit();
}
const frontend = fileURLToPath(new URL("../..", import.meta.url));
const ID = "com.inkleaf.sidecar-test";
const NAME = "Inkleaf Sidecar Test";
const root = await mkdtemp(join(homedir(), "inkleaf-test-"));
// The app finds its data through HOME, so this never touches a real library.
const data = join(root, "Library/Application Support", ID);
const target = join(frontend, "src-tauri/target/desktop-test");
const app = join(target, "debug/bundle/macos", NAME + ".app");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await sleep(50);
  }
}
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Windows on screen. Reading owners needs no permission, unlike titles. */
function windows() {
  const script = `ObjC.import("CoreGraphics"); ObjC.import("Foundation");
    const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)));
    JSON.stringify(list.map((w) => ({ id: w.kCGWindowNumber, owner: w.kCGWindowOwnerName })))`;
  return JSON.parse(execFileSync("osascript", ["-l", "JavaScript", "-e", script], { encoding: "utf8" }));
}

const children = new Set();
const backends = new Set();
function open(env = {}) {
  const child = spawn(join(app, "Contents/MacOS/inkleaf"), [], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: root, NODE_OPTIONS: "--bad-option", ...env },
  });
  children.add(child);
  const run = { child, output: "", closed: once(child, "close") };
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (run.output += chunk));
  return run;
}
async function exitCode(run) {
  await until("the app to exit", () => run.child.exitCode !== null || run.child.signalCode);
  await run.closed;
  return run.child.exitCode;
}
const backendPid = (run) => {
  const found = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .find((m) => m && Number(m[2]) === run.child.pid && m[3].includes("backend/sidecar.mjs"));
  if (found) backends.add(Number(found[1]));
  return found && Number(found[1]);
};
async function ready(run) {
  const match = await until("the backend\n" + run.output, () => {
    if (run.child.exitCode !== null) throw new Error("The app exited early:\n" + run.output);
    return /Backend running on http:\/\/localhost:(\d+)\n/.exec(run.output);
  });
  run.port = Number(match[1]);
  run.api = `http://127.0.0.1:${run.port}/api`;
  run.backend = backendPid(run);
  assert.ok(run.backend, "the backend must be the app's child process");
}
const get = async (url) => {
  const response = await fetch(url);
  assert.ok(response.ok, `${url} answered ${response.status}`);
  return response.json();
};
const create = async (run, title, markdown = "") => {
  const response = await fetch(run.api + "/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, markdown, tags: [], notebookId: "default" }),
  });
  assert.ok(response.ok, "create note " + response.status);
  return response.json();
};
const titles = async (run) => (await get(run.api + "/notes")).map((note) => note.title);

// The page may reach only its backend, so it answers with notes.
const driver = `
  const api = window.__INKLEAF_API_ORIGIN__ + "/api/notes";
  const shown = (text) => document.body.innerText.includes(text);
  const save = (title) => fetch(api, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, markdown: "", tags: [], notebookId: "default" }) });
  const listed = async () => (await fetch(api).then((r) => r.json(), () => [])).map((n) => n.title);
  while (!(await listed()).includes("Linked note")) await new Promise((r) => setTimeout(r, 100));
  // The page may have loaded its list before the test created the note.
  if (!sessionStorage.reloaded) {
    sessionStorage.reloaded = "yes";
    location.reload();
    await new Promise(() => {});
  }
  while (!shown("Linked note")) await new Promise((r) => setTimeout(r, 50));
  await save("Page at " + location.origin + " " + performance.timeOrigin);
  while (!(await listed()).includes("Please quit " + location.origin + new URL(api).port)) await new Promise((r) => setTimeout(r, 100));
  await window.__TAURI_INTERNALS__.invoke("desktop_test_quit");
`;
const pageReports = async (run) =>
  (await titles(run)).filter((title) => title.startsWith("Page at tauri://localhost ")).length;

try {
  const outDir = join(root, "dist");
  await build({
    root: frontend,
    envDir: false,
    logLevel: "error",
    build: { outDir },
    plugins: [
      {
        name: "sidecar-test",
        transformIndexHtml: () => [
          { tag: "script", attrs: { type: "module" }, children: driver, injectTo: "body" },
        ],
      },
    ],
  });
  execFileSync("pnpm", ["--filter", "backend", "build:sidecar"], { cwd: frontend, stdio: "inherit" });
  const config = join(root, "test.conf.json");
  await writeFile(
    config,
    JSON.stringify({
      identifier: ID,
      productName: NAME,
      mainBinaryName: "inkleaf",
      build: { beforeBuildCommand: "", frontendDist: outDir },
      app: {
        windows: [
          // Behind every other window and unfocused, as in run.mjs.
          {
            title: NAME,
            width: 1200,
            height: 800,
            focus: false,
            backgroundThrottling: "disabled",
            alwaysOnBottom: true,
          },
        ],
      },
    }),
  );
  execFileSync(
    "pnpm",
    [
      "exec", "tauri", "build", "--debug", "--bundles", "app", "--features", "desktop-test",
      "--config", "src-tauri/tauri.standalone.conf.json", "--config", config, "--", "--locked",
    ],
    { cwd: frontend, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: target } },
  );
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  const plist = await readFile(join(app, "Contents/Info.plist"), "utf8");
  assert.match(plist, /<key>LSMinimumSystemVersion<\/key>\s*<string>13\.5<\/string>/);

  // A copied development .env must not move the port or the library.
  await mkdir(data, { recursive: true });
  await writeFile(
    join(data, ".env"),
    `PORT=3001\nSQLITE_PATH=${join(root, "wrong.db")}\nMONGODB_URI=mongodb://127.0.0.1:1/\n`,
  );

  const first = open();
  await ready(first);
  assert.notEqual(first.port, 3001);
  // Sync fails because the address in the .env file refuses connections.
  await until("sync to use the .env file", async () =>
    (await get(first.api + "/sync")).lastError?.includes("127.0.0.1:1"),
  );
  const note = await create(first, "Linked note");
  await create(first, "Source note", `[Linked note](inkleaf:note/${note._id})`);
  // The parser is a second Node process inside the signed app.
  await until("the link index", async () =>
    JSON.stringify(await get(`${first.api}/notes/${note._id}/links`)).includes("Source note"),
  );
  await until("the page to save a note", () => pageReports(first));
  await assert.rejects(readFile(join(root, "wrong.db")), { code: "ENOENT" });

  const second = open();
  assert.equal(await exitCode(second), 1);
  assert.match(second.output, /already open/);

  const crashed = first.backend;
  process.kill(crashed, "SIGKILL");
  await until("a new backend on the same port", async () => {
    const pid = backendPid(first);
    return pid && pid !== crashed && fetch(first.api + "/health").then((r) => r.ok, () => false);
  });
  first.backend = backendPid(first);
  assert.ok((await titles(first)).includes("Source note"));

  const quitting = Date.now();
  await create(first, "Please quit tauri://localhost" + first.port);
  assert.equal(await exitCode(first), 0, first.output);
  assert.ok(!alive(first.backend), "quitting must stop the backend");
  assert.ok(Date.now() - quitting < 5000, "the backend didn't stop by itself");

  const third = open();
  await ready(third);
  assert.ok((await titles(third)).includes("Source note"), "notes must survive a relaunch");
  await until("the relaunched page to save a note", async () => (await pageReports(third)) === 2);
  third.child.kill("SIGKILL");
  await until("the backend to stop after a forced kill", () => !alive(third.backend), 5000);

  // A library that can't be opened. The app must say so and quit.
  for (const suffix of ["", "-wal", "-shm"])
    await rm(join(data, "inkleaf.db" + suffix), { force: true });
  await mkdir(join(data, "inkleaf.db"));
  const failed = open();
  assert.equal(await exitCode(failed), 1);
  assert.match(failed.output, /stopped before it was ready/);

  // The alert opens in front of other windows, so only CI shows it. macOS
  // draws it in a process of its own, not in the app.
  if (process.env.CI) {
    const before = new Set(windows().map((w) => w.id));
    const added = () => windows().filter((w) => !before.has(w.id));
    const alerted = open({ INKLEAF_TEST_ALERTS: "1" });
    await until("the startup alert", () => {
      assert.equal(alerted.child.exitCode, null, alerted.output);
      return added().some((w) => w.owner === "UserNotificationCenter");
    }).catch((error) => {
      throw new Error(`${error.message}. New windows: ${JSON.stringify(added())}\n${alerted.output}`);
    });
    console.log("The startup alert is on screen");
  }
  console.log("Tauri passed: standalone app runs its own backend");
} finally {
  for (const child of children) {
    if (child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
  // Each one stops when its app does. Report any that didn't, then stop it.
  await until("backends to stop", () => ![...backends].some(alive), 5000).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
    for (const pid of backends) if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  await rm(app, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
  for (const folder of ["WebKit", "Caches"])
    await rm(join(homedir(), "Library", folder, ID), { recursive: true, force: true });
  await rm(join(homedir(), "Library/Preferences", ID + ".plist"), { force: true });
}
