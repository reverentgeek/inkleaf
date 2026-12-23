// Release rehearsal, outside the regular suite: import and export an archive
// near the 256 MB limit in the real desktop app, and report the memory of
// the app, its web process, Express and its parsers, and how long the commit takes.
//
//   pnpm --filter backend build
//   node tests/desktop/memory.mjs --show-dialogs [--mb=250] [--notes=5000] [--linked=20] [--noise]
//
// `--linked` is the percentage of notes with note links. `--noise` uses text
// that barely compresses, so the archive file is near its largest too.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";
import { Zip, ZipDeflate } from "fflate";
import { MANIFEST_PATH, bodyDigest, manifestEntry, serializeManifest } from "@inkleaf/library-archive";
import { readLibraryArchive } from "@inkleaf/library-archive/reader";
import { memoryByName } from "./process-memory.mjs";
import { requireDialogsAllowed, sleep, startHarness, until } from "./harness.mjs";

requireDialogsAllowed();
const option = (name, fallback) =>
  Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const count = option("notes", 5000);
const linked = option("linked", 20);
const noise = process.argv.includes("--noise");
const bodyBytes = Math.floor((option("mb", 250) * 1024 * 1024) / count);
const MB = 1024 * 1024;
const run = promisify(execFile);

let seed = 7;
const random = (n) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
const words = Array.from({ length: 4000 }, () =>
  Array.from({ length: 2 + random(9) }, () => String.fromCharCode(97 + random(26))).join(""),
);
const id = (i) => (0x6c0000000000 + i).toString(16).padStart(24, "0");
function body(i) {
  const lines = [`# Note ${i}`, ""];
  if (i % 100 < linked)
    for (let k = 0; k < 3; k++) lines.push(`See [Note](inkleaf:note/${id(random(count))}).`, "");
  let length = lines.join("\n").length;
  while (length < bodyBytes - 700) {
    const line = noise
      ? randomBytes(450).toString("base64")
      : Array.from({ length: 80 }, () => words[random(words.length)]).join(" ") + ".";
    lines.push(line, "");
    length += line.length + 2;
  }
  return lines.join("\n");
}

async function writeArchive(path) {
  const file = createWriteStream(path);
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    file.write(chunk);
  });
  const add = async (name, data) => {
    const entry = new ZipDeflate(name, { level: 6 });
    zip.add(entry);
    entry.push(data, true);
    if (file.writableNeedDrain) await once(file, "drain");
  };
  const at = "2026-03-01T00:00:00.000Z";
  const notes = [];
  for (let i = 0; i < count; i++) {
    const bytes = Buffer.from(body(i));
    const record = {
      id: id(i),
      title: `Note ${i}`,
      markdown: "",
      tags: i % 3 ? ["garden/spring"] : [],
      notebookId: "default",
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    };
    notes.push(manifestEntry(record, await bodyDigest(bytes)));
    await add(notes.at(-1).path, bytes);
  }
  const manifest = {
    format: "inkleaf-library",
    version: 1,
    exportedAt: at,
    includesTrash: false,
    notes,
  };
  await add(MANIFEST_PATH, Buffer.from(serializeManifest(manifest)));
  zip.end();
  file.end();
  await once(file, "finish");
  return notes.reduce((sum, n) => sum + n.bytes, 0);
}

const h = await startHarness();
const { page, requests } = h;
const mb = (bytes) => (bytes / MB).toFixed(0) + " MB";
const seconds = (ms) => (ms / 1000).toFixed(1) + " s";

/**
 * Samples resident memory, including processes such as Express's parsers, and
 * the longest wait for a trivial API request. Call the result to report.
 */
let stopSampling = async () => {};
function sample(pids) {
  const peak = {};
  let together = 0;
  let slowest = 0;
  let running = true;
  const memory = (async () => {
    while (running) {
      const now = await memoryByName(pids).catch(() => ({}));
      let total = 0;
      for (const [name, bytes] of Object.entries(now)) {
        peak[name] = Math.max(peak[name] ?? 0, bytes);
        total += bytes;
      }
      together = Math.max(together, total);
      await sleep(200);
    }
  })();
  const health = (async () => {
    while (running) {
      const started = performance.now();
      await fetch(h.api + "/health").then((r) => r.text(), () => {});
      slowest = Math.max(slowest, performance.now() - started);
      await sleep(200);
    }
  })();
  const stop = async () => {
    running = false;
    await Promise.all([memory, health]);
  };
  stopSampling = stop;
  return async (label) => {
    await stop();
    const parts = Object.entries(peak).filter(([, bytes]) => bytes > 0);
    console.log(
      `  ${label}: peak resident ${parts.map(([n, b]) => `${n} ${mb(b)}`).join(", ")}; ` +
        `together ${mb(together)}; slowest health check ${seconds(slowest)}`,
    );
  };
}

/** The kernel's own peak footprint, which counts compressed memory too. */
async function footprints(label, pids) {
  const parts = [];
  for (const [name, pid] of Object.entries(pids)) {
    const { stdout } = await run("footprint", ["-p", String(pid)], { maxBuffer: 64 * MB });
    parts.push(`${name} ${/phys_footprint_peak: (.+)/.exec(stdout)?.[1] ?? "?"}`);
  }
  console.log(`  ${label}: peak footprint since launch ${parts.join(", ")}`);
}

async function open() {
  const quit = await h.launch();
  const [app, web] = await page.invoke("desktop_test_pids");
  return { quit, pids: { app, web, express: h.expressPid } };
}
const shows = (pattern, timeout = 1800000) =>
  until(pattern, async () => {
    const text = (await page.dialog()) ?? "";
    if (/Try again/.test(text)) throw new Error("The app reported: " + text);
    await sleep(200);
    return pattern.test(text);
  }, timeout);

try {
  const source = join(h.root, "source.zip");
  const total = await writeArchive(source);
  console.log(`${count} notes, ${mb(total)} of Markdown, ${mb((await stat(source)).size)} archive`);

  let { quit, pids } = await open();
  console.log("import");
  let done = sample(pids);
  await sleep(2000);
  await done("idle");
  done = sample(pids);
  await page.menu("File", "Import Library…");
  await page.click("^Choose archive");
  await page.answerPanel("open", source);
  let started = performance.now();
  await shows(/holds [\d,]+ notes/);
  console.log("  read, verified and compared in", seconds(performance.now() - started));
  await done("reading");
  done = sample(pids);
  started = performance.now();
  await page.click("^Import [\\d,]+ notes$");
  await shows(/Saving the imported notes/);
  console.log("  uploaded in", seconds(performance.now() - started));
  await done("uploading");
  done = sample(pids);
  await shows(/^[\s\S]*Imported [\d,]+ notes/);
  await done("committing");
  const commit = requests.findLast((r) => r.path.endsWith("/commit"));
  assert.equal(commit.status, 200);
  console.log("  commit request took", seconds(commit.ms));
  await page.click("^Done$");
  await footprints("import", pids);
  await quit();

  ({ quit, pids } = await open());
  console.log("export");
  const target = join(h.root, "export.zip");
  done = sample(pids);
  await page.menu("File", "Export Library…");
  await page.click("^Export [\\d,]+ notes$");
  await page.answerPanel("save", target);
  started = performance.now();
  await shows(/Exported [\d,]+ notes/);
  console.log("  exported in", seconds(performance.now() - started), "to", mb((await stat(target)).size));
  await done("exporting");
  await footprints("export", pids);
  await quit();
  const { manifest } = await readLibraryArchive(await readFile(target));
  assert.equal(manifest.notes.length, count);
  console.log("  the exported archive reads back with every size and SHA-256 intact");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  // A failure can leave a sampler running, which would keep this process alive.
  await stopSampling();
  await h.stop();
}
