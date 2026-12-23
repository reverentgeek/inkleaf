// Shared by the release rehearsal scripts (native.mjs and memory.mjs). Builds
// the frontend and the desktop-test binary, runs Express as its own process
// on a temporary library, and lets the runner drive the real webview. Nothing
// is substituted: menus, dialogs and file access are the production ones.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";

if (process.platform !== "darwin") throw new Error("Run this on macOS");
const frontend = fileURLToPath(new URL("../..", import.meta.url));
const tauriDir = join(frontend, "src-tauri");
const host = "127.0.0.1";
// A process name of its own keeps this webview's data away from the
// unbundled development app, which is called "inkleaf".
const APP = "inkleaf-rehearsal";

/** macOS shows file panels in front of other windows, so ask first. */
export function requireDialogsAllowed() {
  if (process.argv.includes("--show-dialogs")) return;
  console.error("This test opens file panels in front of your work. Add --show-dialogs to run it.");
  process.exit(1);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(what, check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await sleep(50);
  }
}

async function freePort() {
  const { createServer } = await import("node:net");
  const server = createServer().listen(0, host);
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

export async function startHarness() {
  // Inside the home folder, which the production capability requires.
  const root = await mkdtemp(join(homedir(), "inkleaf-test-"));
  const children = [];
  const commands = [];
  const waiting = [];
  const replies = new Map();
  /** Finished API requests: { method, path, ms, status }. */
  const requests = [];
  let web;
  let sequence = 0;

  const stop = async () => {
    for (const child of children)
      if (child.exitCode === null && !child.signalCode) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    waiting.splice(0).forEach((res) => res.destroy());
    await web?.close();
    await rm(root, { recursive: true, force: true });
    for (const folder of ["WebKit", "Caches"])
      await rm(join(homedir(), "Library", folder, APP), { recursive: true, force: true });
    await rm(join(homedir(), "Library/Preferences", APP + ".plist"), { force: true });
  };

  try {
    const apiPort = await freePort();
    const express = spawn(
      process.execPath,
      [join(frontend, "../backend/dist/index.js")],
      {
        stdio: "inherit",
        // NODE_ENV=test stops the backend from loading a .env file.
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          NODE_ENV: "test",
          PORT: String(apiPort),
          SQLITE_PATH: join(root, "test.db"),
          MONGODB_URI: "",
        },
      },
    );
    children.push(express);
    const api = `http://${host}:${apiPort}/api`;
    await until("Express", () => fetch(api + "/health").then((r) => r.ok, () => false));

    const outDir = join(root, "dist");
    const driver = await readFile(new URL("remote.js", import.meta.url), "utf8");
    await build({
      root: frontend,
      envDir: false,
      logLevel: "error",
      build: { outDir },
      define: { "import.meta.env.VITE_API_URL": "window.location.origin" },
      plugins: [
        {
          name: "rehearsal",
          transformIndexHtml: () => [
            { tag: "script", attrs: { type: "module" }, children: driver, injectTo: "body" },
          ],
        },
      ],
    });
    // The configured CSP, with script hashes, as Tauri adds it to a bundle.
    const { app: appConfig } = JSON.parse(await readFile(join(tauriDir, "tauri.conf.json"), "utf8"));
    const html = await readFile(join(outDir, "index.html"), "utf8");
    const hashes = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
      ([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`,
    );
    const csp = appConfig.security.csp
      .replace("script-src 'self'", ["script-src 'self'", ...hashes].join(" "))
      .replace("connect-src", "connect-src 'self'");
    const give = () => {
      while (commands.length && waiting.length)
        waiting.shift().end(JSON.stringify(commands.shift()));
    };
    web = await preview({
      root: frontend,
      envDir: false,
      build: { outDir },
      preview: { host, port: 0, proxy: { "/api": `http://${host}:${apiPort}` } },
      plugins: [
        {
          name: "rehearsal-controls",
          configurePreviewServer(server) {
            server.middlewares.use(async (req, res, next) => {
              res.setHeader("Content-Security-Policy", csp);
              if (req.url.startsWith("/api/")) {
                const started = performance.now();
                res.on("finish", () =>
                  requests.push({
                    method: req.method,
                    path: req.url,
                    ms: performance.now() - started,
                    status: res.statusCode,
                  }),
                );
                return next();
              }
              if (req.url === "/__test/next") {
                waiting.push(res);
                return give();
              }
              if (req.url === "/__test/reply") {
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                replies.get(reply.id)?.(reply);
                replies.delete(reply.id);
                return res.end("null");
              }
              next();
            });
          },
        },
      ],
    });

    const window = {
      title: "Inkleaf rehearsal",
      width: 1200,
      height: 800,
      focus: false,
      backgroundThrottling: "disabled",
      alwaysOnBottom: true,
    };
    const devUrl = `http://${host}:${web.httpServer.address().port}`;
    execFileSync(
      "cargo",
      ["build", "--quiet", "--locked", "--features", "desktop-test", "--target-dir", "target/desktop-test"],
      {
        cwd: tauriDir,
        stdio: "inherit",
        env: {
          ...process.env,
          TAURI_CONFIG: JSON.stringify({
            identifier: "com.inkleaf.rehearsal",
            build: { devUrl },
            app: { windows: [window] },
          }),
        },
      },
    );
    const binary = join(root, APP);
    await copyFile(join(tauriDir, "target/desktop-test/debug/inkleaf"), binary);

    const send = (op, args, timeout = 60000) =>
      new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          replies.delete(id);
          reject(new Error(`The webview didn't answer "${op}"`));
        }, timeout);
        replies.set(id, (reply) => {
          clearTimeout(timer);
          if (reply.error !== undefined) reject(new Error(reply.error));
          else resolve(reply.value);
        });
        commands.push({ id, op, args });
        give();
      });
    const page = {
      read: () => send("read"),
      dialog: () => send("dialog", undefined, 300000),
      invoke: (command, args) => send("invoke", { command, args }),
      click: (text, selector = "button", timeout = 15000) =>
        until(`"${text}"`, () => send("click", { selector, text }), timeout),
      menu: (menu, item) => page.invoke("desktop_test_click_menu", { menu, item }),
      /** Wait for a real file panel of this kind; returns its file name. */
      async panel(kind) {
        let shown;
        await until(kind + " panel", async () => {
          shown = await page.invoke("desktop_test_panel", { action: "look" });
          return shown?.[0] === kind;
        });
        // Let the sheet finish opening before it is answered.
        await sleep(400);
        return shown[1];
      },
      async cancelPanel(kind) {
        const name = await page.panel(kind);
        await page.invoke("desktop_test_panel", { action: "cancel" });
        await page.panelGone();
        return name;
      },
      async answerPanel(kind, path) {
        const name = await page.panel(kind);
        await page.invoke("desktop_test_panel", { action: "answer", path });
        await page.panelGone();
        return name;
      },
      panelGone: () =>
        until("panel to close", async () => !(await page.invoke("desktop_test_panel", { action: "look" }))),
    };

    return {
      root,
      api,
      page,
      requests,
      expressPid: express.pid,
      stop,
      /** `maxFileKb` makes larger writes by the app fail, as a full disk would. */
      async launch({ maxFileKb } = {}) {
        waiting.splice(0).forEach((res) => res.destroy());
        const child = maxFileKb
          ? spawn(
              "/bin/sh",
              ["-c", `trap '' XFSZ; ulimit -f ${maxFileKb}; exec "$0"`, binary],
              { stdio: "inherit" },
            )
          : spawn(binary, [], { stdio: "inherit" });
        children.push(child);
        await page.read();
        // Menu listeners subscribe shortly after the first render.
        await until("the app", async () => /note/i.test((await page.read()).page), 20000);
        await sleep(500);
        return async () => {
          child.kill("SIGKILL");
          await once(child, "exit");
        };
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
