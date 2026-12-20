// Launch the actual macOS binary twice on a private origin. Test code and
// the file picker substitute live only in this temporary Vite build.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { build, preview } from "vite";

if (process.platform !== "darwin") throw new Error("Run this test on macOS");
const root = await mkdtemp(join(homedir(), "inkleaf-test-"));
const output = join(root, "draft.md");
const outDir = join(root, "dist");
Object.assign(process.env, {
  SQLITE_PATH: join(root, "test.db"),
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});
const { app } = await import("../../../backend/dist/app.js");
const { closeSqlite } = await import("../../../backend/dist/db/sqlite.js");
const { createNote, getNoteById } =
  await import("../../../backend/dist/services/notes.service.js");
const host = "127.0.0.1";
let web, api, apiPort, result;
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

async function launch(phase) {
  result = Promise.withResolvers();
  const child = spawn("src-tauri/target/desktop-test/debug/inkleaf", [], {
    stdio: "inherit",
  });
  const exited = once(child, "exit");
  const timeout = setTimeout(
    () => result.reject(new Error("Webview timed out: " + phase)),
    45000,
  );
  try {
    const message = await Promise.race([result.promise, exited]);
    assert.equal(message, phase, "Unexpected desktop result: " + message);
    console.log("Tauri passed:", phase);
  } finally {
    clearTimeout(timeout);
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
            return `export const save = async () => ${JSON.stringify(output)}, open = async () => null;`;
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
            if (req.url.startsWith("/api/") && !api.listening)
              return req.socket.destroy();
            if (req.method !== "POST" || !req.url.startsWith("/__test/"))
              return next();
            try {
              const command = decodeURIComponent(req.url.slice(8));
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
        { title: "Inkleaf test", width: 1200, height: 800, focus: false },
      ],
    },
  };
  execFileSync(
    "cargo",
    ["build", "--quiet", "--locked", "--target-dir", "target/desktop-test"],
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
  await launch("recovery");
  const saved = await getNoteById(note._id);
  assert.equal(saved.title, "Desktop draft");
  assert.equal(saved.markdown, "Edited offline");
} finally {
  await web?.close();
  await stopApi();
  await rm(root, { recursive: true, force: true });
}
