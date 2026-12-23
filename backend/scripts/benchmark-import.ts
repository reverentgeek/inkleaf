// Measures a library import on a synthetic archive in a temporary SQLite
// file: preview, staging uploads, and the commit, with the write
// transaction timed separately from the verification and link rewriting
// that run before it. No application database, HTTP server, external
// service or sync loop is used.
//
//   pnpm --filter "@inkleaf/*" build
//   pnpm --filter backend exec tsx scripts/benchmark-import.ts [notes] [--large] [--pad=KB]
//
// `--large` adds the two reference notes (about 5 MB each), uploaded in
// 1 MiB chunks. `--pad=KB` grows every note body by that many kilobytes.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

Object.assign(process.env, {
  NODE_ENV: "test",
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  VOYAGE_API_KEY: "",
  OPENAI_API_KEY: "",
});

const count = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 2000);
const withLarge = process.argv.includes("--large");
const pad = Number(process.argv.find((a) => a.startsWith("--pad="))?.slice(6) ?? 0);
const dir = mkdtempSync(join(tmpdir(), "inkleaf-import-bench-"));
const { config } = await import("../src/config.js");
Object.assign(config, { sqlitePath: join(dir, "bench.db") });
const { getSqlite, closeSqlite } = await import("../src/db/sqlite.js");
const service = await import("../src/services/library-import.service.js");
const archive = await import("@inkleaf/library-archive");
const { largeNoteFixtures } = await import("@inkleaf/library-archive/fixtures");
const { mayContainBoundNoteLinks, parseNoteLinks } = await import("@inkleaf/note-links");

const id = (i: number) => (0x6c0000000000 + i).toString(16).padStart(24, "0");
let seed = 7;
const random = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed % n;
};
const filler = "Soil moisture, pruning cuts and spring growth along the north fence. ";

function body(i: number): string {
  const parts = [`# Note ${i}`, "", filler.repeat(6)];
  // About 60% of notes link to three others, some outside the archive.
  if (i % 5 < 3)
    for (let k = 0; k < 3; k++)
      parts.push(`See [Note](inkleaf:note/${id(random(count + 50))}) for details.`);
  parts.push("", "```", `[code](inkleaf:note/${id(i)})`, "```");
  if (pad) parts.push("", filler.repeat(Math.ceil((pad * 1024) / filler.length)));
  return parts.join("\n");
}

const at = "2026-03-01T00:00:00.000Z";
const records: Array<import("@inkleaf/library-archive").LibraryExportRecord> = [];
for (let i = 0; i < count; i++)
  records.push({
    id: id(i),
    title: `Note ${i}`,
    markdown: body(i),
    tags: i % 3 ? ["garden/spring"] : [],
    notebookId: "default",
    createdAt: at,
    updatedAt: at,
    deletedAt: i % 20 === 0 ? at : null,
  });
if (withLarge)
  largeNoteFixtures().forEach((f, k) =>
    records.push({
      id: id(count + 100 + k),
      title: f.title,
      markdown: f.markdown,
      tags: [],
      notebookId: "default",
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    }),
  );

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const ms = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6;
const bodyBytes = records.reduce((sum, r) => sum + Buffer.byteLength(r.markdown), 0);
console.log(
  `${records.length} notes, ${(bodyBytes / 1024 / 1024).toFixed(1)} MB of Markdown${withLarge ? " (with both reference notes)" : ""}`,
);

try {
  getSqlite();
  const notes = records.map((r) => {
    const bytes = Buffer.from(r.markdown, "utf8");
    return { ...r, bytes: bytes.length, sha256: sha(bytes) };
  });

  let start = process.hrtime.bigint();
  const results: Array<import("@inkleaf/library-archive").LibraryImportPreviewResult> = [];
  let receiptSeq = 0;
  for (let i = 0; i < notes.length; i += archive.IMPORT_PREVIEW_MAX_NOTES) {
    const batch = notes.slice(i, i + archive.IMPORT_PREVIEW_MAX_NOTES).map(({ markdown, ...n }) => ({
      ...n,
      // Like the webview, parse only bodies that contain the link prefix.
      targets: [
        ...new Set(
          (mayContainBoundNoteLinks(markdown) ? parseNoteLinks(markdown) : [])
            .filter((o) => o.kind === "bound" && o.targetId)
            .map((o) => o.targetId!),
        ),
      ],
    }));
    const response = await service.previewImport(batch);
    receiptSeq = response.receiptSeq;
    results.push(...response.notes);
  }
  console.log(`preview, including link parsing done by the webview: ${ms(start).toFixed(0)} ms`);

  const jobId = randomBytes(16).toString("hex");
  const entries = notes.map((n, i) => ({
    id: n.id,
    action: "import" as const,
    fingerprint: results[i].fingerprint,
    bytes: n.bytes,
    upload: archive.fitsImportRequest(n) ? ("batch" as const) : ("chunks" as const),
    observed: { status: results[i].status, localId: null, localUpdatedAt: null, placeholder: null },
  }));
  service.createImportJob({ id: jobId, exportedAt: at, receiptSeq, entries });

  start = process.hrtime.bigint();
  let batch: typeof notes = [];
  let size = 0;
  let number = 0;
  const flush = async () => {
    if (batch.length) await service.stageBatch(jobId, number++, batch);
    batch = [];
    size = 0;
  };
  for (const [i, n] of notes.entries()) {
    if (entries[i].upload === "chunks") {
      const { markdown, ...header } = n;
      await service.stageNoteHeader(jobId, header);
      const bytes = Buffer.from(markdown, "utf8");
      for (let c = 0; c < archive.importChunkCount(bytes.length); c++)
        service.stageChunk(
          jobId,
          n.id,
          c,
          bytes.subarray(c * archive.IMPORT_CHUNK_BYTES, (c + 1) * archive.IMPORT_CHUNK_BYTES),
        );
      continue;
    }
    const request = archive.importRequestBytes(n);
    if (batch.length && (size + request > archive.IMPORT_REQUEST_LIMIT_BYTES || batch.length >= archive.IMPORT_BATCH_MAX_NOTES))
      await flush();
    batch.push(n);
    size += request;
  }
  await flush();
  console.log(`staging uploads: ${ms(start).toFixed(0)} ms in ${number} batches`);

  // Time the write transaction itself: BEGIN IMMEDIATE to COMMIT.
  const db = getSqlite();
  const exec = db.exec.bind(db);
  let begin = 0n;
  let transaction = 0;
  db.exec = (sql: string) => {
    if (sql === "BEGIN IMMEDIATE") begin = process.hrtime.bigint();
    exec(sql);
    if (sql === "COMMIT" && begin) transaction = ms(begin);
  };
  start = process.hrtime.bigint();
  const receipt = await service.commitImport(jobId);
  const commit = ms(start);
  db.exec = exec;
  // Verification and link rewriting yield between notes; only the
  // transaction holds the event loop and the SQLite write lock.
  console.log(`commit: ${commit.toFixed(0)} ms total, of which the write transaction ${transaction.toFixed(0)} ms`);
  console.log(
    `imported ${receipt.counts.imported} (${receipt.counts.trash} in Trash), ${receipt.counts.placeholders} placeholders`,
  );
} finally {
  closeSqlite();
  rmSync(dir, { recursive: true, force: true });
}
