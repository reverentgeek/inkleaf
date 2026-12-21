// Measures the offline link index on a synthetic library in a temporary
// SQLite file: initial backfill, one-note reindex, link reads and the save
// path with and without the indexing triggers. No application database,
// external service or sync loop is used.
//
//   pnpm --filter @inkleaf/note-links build
//   pnpm --filter backend exec tsx scripts/benchmark-links.ts [notes]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

Object.assign(process.env, {
  NODE_ENV: "test",
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});

const count = Number(process.argv[2] ?? 2000);
const dir = mkdtempSync(join(tmpdir(), "inkleaf-link-bench-"));
const { config } = await import("../src/config.js");
Object.assign(config, { sqlitePath: join(dir, "bench.db") });
const { getSqlite, closeSqlite, LINK_INDEX_TRIGGERS } =
  await import("../src/db/sqlite.js");
const notes = await import("../src/services/notes.service.js");
const links = await import("../src/services/links.service.js");

const id = (i: number) => (0x6b0000000000 + i).toString(16).padStart(24, "0");
const HUB = id(0);
const HUB_SOURCES = Math.min(500, count - 1);
let seed = 42;
const random = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed % n;
};
const filler =
  "Soil moisture, pruning cuts and spring growth along the north fence. ";

function body(i: number): string {
  const parts = [`# Note ${i}`, "", filler.repeat(6)];
  // About 60% of notes link: three bound links, one title reference, and a
  // link to the hub from the first sources.
  if (i % 5 < 3) {
    for (let k = 0; k < 3; k++)
      parts.push(
        `See [Note](inkleaf:note/${id(1 + random(count - 1))}) for details.`,
      );
    parts.push(`Maybe [[Unwritten ${i % 50}]].`);
  }
  if (i >= 1 && i <= HUB_SOURCES)
    parts.push(`Back to the [hub](inkleaf:note/${HUB}).`);
  parts.push("", "```", `[[Not a link ${i}]]`, "```");
  return parts.join("\n");
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return `p50 ${at(0.5).toFixed(2)} ms, p95 ${at(0.95).toFixed(2)} ms, max ${sorted.at(-1)!.toFixed(2)} ms`;
}
async function time<T>(fn: () => Promise<T> | T): Promise<number> {
  const start = performance.now();
  await fn();
  return performance.now() - start;
}

try {
  const db = getSqlite();
  const insert = db.prepare(
    `INSERT INTO notes (id, title, markdown, tags, created_at, updated_at) VALUES (?, ?, ?, '[]', ?, ?)`,
  );
  let bytes = 0;
  db.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    const markdown = body(i);
    bytes += markdown.length;
    insert.run(id(i), `Note ${i}`, markdown, i, i);
  }
  db.exec("COMMIT");
  console.log(
    `${count} notes, ${(bytes / 1024 / 1024).toFixed(1)} MB of Markdown, all queued by the insert trigger`,
  );

  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  const backfill = await time(() => links.drainLinkIndex());
  lag.disable();
  const rows = (
    db.prepare("SELECT COUNT(*) AS c FROM note_links").get() as { c: number }
  ).c;
  console.log(
    `Initial backfill: ${backfill.toFixed(0)} ms for ${count} notes (${rows} occurrences); ` +
      `event loop delay p99 ${(lag.percentile(99) / 1e6).toFixed(1)} ms, max ${(lag.max / 1e6).toFixed(1)} ms`,
  );

  const target = id(1);
  const saveLoop = async (label: string) => {
    const samples: number[] = [];
    for (let k = 0; k < 200; k++)
      samples.push(
        await time(() =>
          notes.updateNote(target, {
            markdown: body(1) + `\n\n${label} ${k} [[${label} ${k}]]`,
          }),
        ),
      );
    return stats(samples);
  };
  console.log(`One-note save (with triggers): ${await saveLoop("Edit")}`);
  await links.drainLinkIndex();
  const reindex: number[] = [];
  for (let k = 0; k < 50; k++) {
    await notes.updateNote(target, {
      markdown: body(1) + `\n\nAgain ${k} [[Again ${k}]]`,
    });
    reindex.push(await time(() => links.drainLinkIndex()));
  }
  console.log(`One-note reindex after save: ${stats(reindex)}`);

  const read = async (fn: () => unknown) => {
    for (let k = 0; k < 20; k++) fn();
    const samples: number[] = [];
    for (let k = 0; k < 200; k++) samples.push(await time(fn));
    return stats(samples);
  };
  const hub = links.getNoteLinks(HUB)!;
  console.log(
    `Hub links (page of ${hub.backlinks.length} of ${hub.backlinkCount} backlink sources): ${await read(() => links.getNoteLinks(HUB))}`,
  );
  console.log(
    `Typical note links: ${await read(() => links.getNoteLinks(id(7)))}`,
  );
  console.log(
    `Unresolved page of 50: ${await read(() => links.listUnresolved("all", 50, 0))}`,
  );

  // Same save path as 1.8.0: without the indexing triggers.
  for (const name of LINK_INDEX_TRIGGERS) db.exec(`DROP TRIGGER ${name}`);
  console.log(`One-note save (without triggers): ${await saveLoop("Bare")}`);

  const rebuild = await time(async () => {
    closeSqlite();
    getSqlite(); // reopening recreates the triggers
    links.rebuildLinkIndex();
    await links.drainLinkIndex();
  });
  console.log(`Full rebuild: ${rebuild.toFixed(0)} ms`);
} finally {
  await links.stopLinkIndexer();
  closeSqlite();
  rmSync(dir, { recursive: true, force: true });
}
