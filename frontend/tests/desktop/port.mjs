// Launch the real macOS app with its assets embedded, as in a release, and a
// backend on a port chosen at launch. Only this way does Tauri itself apply
// the content security policy, which must allow that port and no other.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

if (process.platform !== "darwin") throw new Error("Run this test on macOS");
const frontend = fileURLToPath(new URL("../..", import.meta.url));
// A process name of its own keeps this webview's data away from the app's.
const APP = "inkleaf-port-test";
const root = await mkdtemp(join(homedir(), "inkleaf-test-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  SQLITE_PATH: join(root, "test.db"),
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../../backend/dist/app.js");
const { closeSqlite } = await import("../../../backend/dist/db/sqlite.js");
const { createNote } = await import("../../../backend/dist/services/notes.service.js");

const report = Promise.withResolvers();
const origins = new Set();
const backend = createServer((req, res) => {
  if (req.headers.origin) origins.add(req.headers.origin);
  if (!req.url.startsWith("/__test/")) return app(req, res);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end();
  report.resolve(JSON.parse(decodeURIComponent(req.url.slice(8))));
});
let strangerRequests = 0;
const stranger = createServer((_req, res) => {
  strangerRequests++;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end();
});
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};

let child, timer;
try {
  const [port, strangerPort] = [await listen(backend), await listen(stranger)];
  await createNote({ title: "On a chosen port", markdown: "", tags: [], notebookId: "default" });

  // Reports once the app has listed the note from the backend.
  const driver = `
    const blocked = [];
    addEventListener("securitypolicyviolation", (e) => blocked.push(e.effectiveDirective + " " + e.blockedURI));
    const listed = () => document.body.innerText.includes("On a chosen port");
    for (let i = 0; i < 300 && !listed(); i++) await new Promise((r) => setTimeout(r, 50));
    const reached = await fetch("http://127.0.0.1:${strangerPort}/").then(() => true, () => false);
    await new Promise((r) => setTimeout(r, 100));
    const message = { page: location.origin, listed: listed(), reached, blocked };
    await fetch(window.__INKLEAF_API_ORIGIN__ + "/__test/" + encodeURIComponent(JSON.stringify(message)));
  `;
  const outDir = join(root, "dist");
  await build({
    root: frontend,
    envDir: false,
    logLevel: "error",
    build: { outDir },
    plugins: [
      {
        name: "port-test",
        transformIndexHtml: () => [
          { tag: "script", attrs: { type: "module" }, children: driver, injectTo: "body" },
        ],
      },
    ],
  });
  execFileSync(
    "cargo",
    [
      "build", "--quiet", "--locked",
      // Embeds the assets instead of loading a development server.
      "--features", "desktop-test,tauri/custom-protocol",
      "--target-dir", "target/desktop-test",
    ],
    {
      cwd: join(frontend, "src-tauri"),
      stdio: "inherit",
      env: {
        ...process.env,
        TAURI_CONFIG: JSON.stringify({
          identifier: "com.inkleaf.port-test",
          build: { devUrl: null, frontendDist: outDir },
          app: {
            windows: [
              // Behind every other window and unfocused, as in run.mjs.
              {
                title: "Inkleaf port test",
                width: 1200,
                height: 800,
                focus: false,
                backgroundThrottling: "disabled",
                alwaysOnBottom: true,
              },
            ],
          },
        }),
      },
    },
  );
  const binary = join(root, APP);
  await copyFile(join(frontend, "src-tauri/target/desktop-test/debug/inkleaf"), binary);
  child = spawn(binary, [], {
    stdio: "inherit",
    env: { ...process.env, INKLEAF_BACKEND_PORT: String(port) },
  });
  child.once("exit", (code) => report.reject(new Error(`The app exited early (${code})`)));
  timer = setTimeout(() => report.reject(new Error("The webview didn't report")), 45_000);
  const seen = await report.promise;
  assert.equal(seen.page, "tauri://localhost", "the app must load its embedded assets");
  assert.equal(seen.listed, true, "the note list didn't load from the chosen port");
  assert.ok(origins.has("tauri://localhost"));
  assert.equal(seen.reached, false, "the webview reached another local port");
  assert.equal(strangerRequests, 0);
  assert.ok(
    seen.blocked.some((b) => b.startsWith("connect-src ") && b.includes(`:${strangerPort}`)),
    "the policy didn't block it: " + JSON.stringify(seen.blocked),
  );
  console.log("Tauri passed: backend port chosen at launch");
} finally {
  clearTimeout(timer);
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  for (const server of [backend, stranger]) {
    server.close();
    server.closeAllConnections();
  }
  closeSqlite();
  await rm(root, { recursive: true, force: true });
  for (const folder of ["WebKit", "Caches"])
    await rm(join(homedir(), "Library", folder, APP), { recursive: true, force: true });
  await rm(join(homedir(), "Library/Preferences", APP + ".plist"), { force: true });
}
