import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the backend reports a port already in use and exits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inkleaf-startup-"));
  const other = createServer().listen(0, "127.0.0.1");
  await once(other, "listening");
  const { port } = other.address() as AddressInfo;
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      MONGODB_URI: "",
      SQLITE_PATH: join(dir, "notes.db"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  // A backend that stays alive is killed, which leaves no exit code.
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [code] = await once(child, "close");
    assert.equal(code, 1, output);
    assert.match(output, new RegExp(`Port ${port} is already in use`));
    assert.doesNotMatch(output, /Backend running/);
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    other.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("PORT=0 picks a free port and the backend reports it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inkleaf-startup-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, NODE_ENV: "test", PORT: "0", MONGODB_URI: "", SQLITE_PATH: join(dir, "notes.db") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    let output = "";
    for await (const chunk of child.stdout) {
      output += chunk;
      if (/Backend running on .*\n/.test(output)) break;
    }
    const port = Number(/Backend running on http:\/\/localhost:(\d+)\n/.exec(output)?.[1]);
    assert.ok(port > 0, output);
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.deepEqual(await health.json(), { status: "ok" });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
