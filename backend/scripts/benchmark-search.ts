// Compare the two local HTTP paths in one process with the same dependency
// versions. No application database, external service or sync loop is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

Object.assign(process.env, {
  NODE_ENV: "test",
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});

const workspace = resolve(import.meta.dirname, "..");
const baseline = mkdtempSync(join(workspace, ".search-baseline-"));
const samples = 200;
const warmup = 30;

async function start(source: string) {
  const load = (file: string) => import(pathToFileURL(join(source, file)).href);
  const { app } = (await load("app.ts")) as typeof import("../src/app.js");
  const { getSqlite, closeSqlite } = (await load(
    "db/sqlite.ts",
  )) as typeof import("../src/db/sqlite.js");
  const insert = getSqlite().prepare(`INSERT INTO notes
    (id,title,markdown,tags,created_at,updated_at) VALUES(?,?,?,?,?,?)`);
  for (let i = 0; i < 200; i++) {
    insert.run(
      i.toString(16).padStart(24, "0"),
      "Orchard " + i,
      "Grafting notes. " + "Spring growth and soil moisture. ".repeat(30),
      JSON.stringify([i % 2 ? "garden/spring" : "orchard"]),
      i,
      i,
    );
  }
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}/api/search?q=grafting`,
    close() {
      server.close();
      closeSqlite();
    },
  };
}

const instances: Awaited<ReturnType<typeof start>>[] = [];
try {
  const archive = execFileSync("git", ["archive", "refs/tags/v1.6.3", "src"], {
    cwd: workspace,
  });
  execFileSync("tar", ["-xf", "-"], { input: archive, cwd: baseline });
  for (const dir of [baseline, workspace])
    instances.push(await start(join(dir, "src")));
  console.log(process.version, process.platform, process.arch);
  for (const suffix of ["", "&tags=garden"]) {
    const timings: number[][] = [[], []];
    const sizes: number[] = [];
    for (let i = 0; i < samples + warmup; i++) {
      // Alternate the order to reduce warm cache and scheduling effects.
      for (const index of i % 2 ? [0, 1] : [1, 0]) {
        const startTime = performance.now();
        const response = await fetch(instances[index].url + suffix);
        const body = await response.text();
        const elapsed = performance.now() - startTime;
        assert.equal(response.status, 200);
        assert.equal(JSON.parse(body).length, 20);
        if (i >= warmup) timings[index].push(elapsed);
        sizes[index] = Buffer.byteLength(body);
      }
    }
    for (const [i, times] of timings.entries()) {
      times.sort((a, b) => a - b);
      const ms = (fraction: number) =>
        times[Math.ceil(samples * fraction) - 1].toFixed(3);
      console.log(
        i ? "current" : "v1.6.3",
        suffix || "unfiltered",
        sizes[i],
        "bytes",
        ms(0.5),
        "ms p50",
        ms(0.95),
        "ms p95",
      );
    }
  }
} finally {
  for (const instance of instances) instance.close();
  rmSync(baseline, { recursive: true, force: true });
}
