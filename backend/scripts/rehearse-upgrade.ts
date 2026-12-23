// Rehearses an upgrade from a real older build, and the way back, with a
// fixed synthetic library: upgrade twice, export and restore, reopen with
// the older build, back up with WAL files and hard kills mid-upgrade.
//
// Every backend is a separate process on a free loopback port, with Atlas
// and the embedding providers unconfigured, against stores in a temporary
// folder. NODE_ENV=test keeps each version from loading a .env file.
//
//   git archive v1.8.0 | tar -x -C <empty folder>
//   (cd <folder> && pnpm install --frozen-lockfile && pnpm --filter backend build)
//   pnpm build
//   pnpm --filter backend exec tsx scripts/rehearse-upgrade.ts <folder> [--kills=N] [--keep=DIR]
//
// `--keep=DIR` keeps the stores in DIR, which must be empty. Exits with 1
// if any check fails.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  fitsImportRequest,
  importFingerprint,
  type LibraryExportPage,
  type LibraryExportRecord,
  type LibraryImportPreviewResponse,
  type LibraryImportReceipt,
} from "@inkleaf/library-archive";
import { parseNoteLinks, remapNoteLinkTargets } from "@inkleaf/note-links";

const oldRoot = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "");
const option = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const kills = Number(option("kills") ?? 12);
const oldEntry = join(oldRoot, "backend/dist/index.js");
const newEntry = resolve(import.meta.dirname, "../dist/index.js");
for (const entry of [oldEntry, newEntry])
  if (!existsSync(entry)) {
    console.error(`Missing ${entry}. See the header of this script.`);
    process.exit(2);
  }
const oldVersion = (
  JSON.parse(readFileSync(join(oldRoot, "package.json"), "utf8")) as { version: string }
).version;
const keep = option("keep");
if (keep) {
  mkdirSync(keep, { recursive: true });
  if (readdirSync(keep).length) throw new Error("--keep needs an empty folder");
}
const dir = keep ?? mkdtempSync(join(tmpdir(), "inkleaf-rehearsal-"));

let failed = 0;
async function check(name: string, run: () => unknown) {
  try {
    const detail = await run();
    console.log(`PASS  ${name}${typeof detail === "string" ? ` (${detail})` : ""}`);
  } catch (error) {
    failed++;
    const message = error instanceof Error ? error.message : String(error);
    console.log(`FAIL  ${name}\n      ${message.split("\n").slice(0, 30).join("\n      ")}`);
  }
}

// --- Processes and stores ---------------------------------------------------

interface Backend {
  child: ChildProcess;
  api: <T = any>(path: string, method?: string, body?: unknown, expected?: number) => Promise<T>;
  log: () => string;
  base: string;
}
const running = new Set<ChildProcess>();

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, "close");
  return port;
}

function launch(entry: string, sqlitePath: string, port: number) {
  const child = spawn(process.execPath, [entry], {
    // Only what Node needs. No setting or credential of the caller leaks in.
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      NODE_ENV: "test",
      PORT: String(port),
      SQLITE_PATH: sqlitePath,
      MONGODB_URI: "",
      MONGODB_DB: "rehearsal",
      OPENAI_API_KEY: "",
      VOYAGE_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  child.once("exit", () => running.delete(child));
  let output = "";
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  return { child, log: () => output };
}

async function start(entry: string, sqlitePath: string): Promise<Backend> {
  const port = await freePort();
  const { child, log } = launch(entry, sqlitePath, port);
  const base = `http://127.0.0.1:${port}/api`;
  const until = Date.now() + 60_000;
  while (!log().includes("Backend running")) {
    if (child.exitCode !== null || Date.now() > until)
      throw new Error(`Backend didn't start: ${log().slice(-2000)}`);
    await delay(10);
  }
  const api = async (path: string, method = "GET", body?: unknown, expected?: number) => {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (expected ? response.status !== expected : !response.ok)
      throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  return { child, api: api as Backend["api"], log, base };
}

async function stop(backend: { child: ChildProcess }, signal: NodeJS.Signals = "SIGTERM") {
  if (backend.child.exitCode !== null || backend.child.signalCode !== null) return;
  const exited = once(backend.child, "exit");
  backend.child.kill(signal);
  await exited;
}

const parts = ["", "-wal", "-shm"];
function copyStore(from: string, to: string, files = parts) {
  for (const part of parts) rmSync(to + part, { force: true });
  for (const part of files) if (existsSync(from + part)) copyFileSync(from + part, to + part);
}
/** Run a read or a fixture change on a store no backend has open. */
function withStore<T>(path: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

type Row = Record<string, unknown>;
const all = (db: DatabaseSync, sql: string, ...args: string[]): Row[] =>
  db.prepare(sql).all(...args).map((r) => ({ ...r }));

/** Everything the older build stored. Columns it didn't have are left out. */
function dump(path: string, columns?: Record<string, string[]>) {
  return withStore(path, (db) => {
    const tables = ["notes", "note_revisions", "sync_state"].filter(
      (t) => all(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", t).length,
    );
    const names: Record<string, string[]> = {};
    const rows: Record<string, Row[]> = {};
    for (const table of columns ? Object.keys(columns) : tables) {
      names[table] =
        columns?.[table] ?? all(db, `PRAGMA table_info(${table})`).map((c) => String(c.name));
      rows[table] = all(db, `SELECT ${names[table].join(", ")} FROM ${table} ORDER BY 1`);
    }
    return { names, rows };
  });
}

type Edge = [string, number, string | null, string, number, number];
function storedEdges(db: DatabaseSync): Edge[] {
  return all(
    db,
    "SELECT * FROM note_links ORDER BY source_id, ordinal",
  ).map((r) => [
    r.source_id, r.ordinal, r.target_id, r.label, r.start_offset, r.end_offset,
  ] as Edge);
}
function parsedEdges(notes: Row[]): Edge[] {
  return [...notes]
    .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))
    .flatMap((n) =>
      parseNoteLinks(String(n.markdown)).map(
        (o): Edge => [String(n.id), o.ordinal, o.targetId, o.label, o.start, o.end],
      ),
    );
}

/** The derived link and search indexes match the notes exactly. */
function checkIndexes(path: string): string {
  return withStore(path, (db) => {
    assert.equal(all(db, "PRAGMA integrity_check")[0].integrity_check, "ok");
    assert.deepEqual(all(db, "PRAGMA foreign_key_check"), []);
    // rank = 1 also compares the index with the content it reads.
    db.exec("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)");
    assert.deepEqual(all(db, "SELECT * FROM link_index_state WHERE pending = 1"), []);
    const notes = all(db, "SELECT * FROM notes");
    assert.equal(all(db, "SELECT * FROM link_index_state").length, notes.length);
    const edges = storedEdges(db);
    assert.deepEqual(edges, parsedEdges(notes));
    assert.deepEqual(
      all(db, "SELECT name FROM sqlite_master WHERE name = 'notes_au'"),
      [],
    );
    return `${notes.length} notes, ${edges.length} links`;
  });
}

async function indexed(backend: Backend) {
  const until = Date.now() + 120_000;
  for (;;) {
    const status = await backend.api<{ pending: number }>("/links/status");
    if (status.pending === 0) return;
    if (Date.now() > until) throw new Error("Link indexing didn't finish");
    await delay(20);
  }
}

// --- The library ------------------------------------------------------------

const MISSING = "0123456789abcdef01234567";
const link = (label: string, id: string) => `[${label}](inkleaf:note/${id})`;
interface NoteReply {
  _id: string;
  title: string;
  markdown: string;
  tags: string[];
  updatedAt: string;
}

/** Built through the older build's own API, so its triggers and history apply. */
async function createLibrary({ api }: Backend) {
  const ids: Record<string, string> = {};
  const create = async (key: string, title: string, tags: string[] = []) => {
    const note = await api<NoteReply>("/notes", "POST", { title, markdown: `# ${title}\n`, tags });
    ids[key] = note._id;
  };
  const write = async (key: string, markdown: string) => {
    const note = await api<NoteReply>(`/notes/${ids[key]}`);
    await api(`/notes/${ids[key]}`, "PUT", { markdown, expectedUpdatedAt: note.updatedAt });
  };
  await create("apples", "Orchard", ["garden/spring", "garden/fruit/apples"]);
  await create("pears", "Orchard", ["garden/fruit/pears"]);
  await create("cafe", "Café à Montréal", ["voyages/été/Québec"]);
  await create("han", "果樹園", ["園芸/果樹"]);
  await create("cyrillic", "Сад и огород", ["сад"]);
  await create("arabic", "حديقة الورد");
  await create("cycleA", "Cycle A");
  await create("cycleB", "Cycle B");
  await create("cycleC", "Cycle C");
  await create("self", "Loop");
  await create("renamed", "Old trellis");
  await create("compost", "Compost");
  await create("purged", "Shredded");
  await create("code", "Snippets");
  await create("hub", "Planting log", ["garden/log"]);

  await write("apples", `Apple rows quincewort. Next: ${link("the pears", ids.pears)}.\n`);
  await write("pears", `Pear rows. Before: ${link("Orchard", ids.apples)}\r\nCRLF kept\r\n`);
  await write("cafe", `Crème brûlée près de ${link("果樹園", ids.han)} 🍎 and ${link("Сад", ids.cyrillic)}.`);
  await write("han", `梨と林檎。${link("カフェ", ids.cafe)}`);
  await write("cyrillic", `Яблоки. ${link("ورد", ids.arabic)}`);
  await write("cycleA", `To ${link("B", ids.cycleB)}`);
  await write("cycleB", `To ${link("C", ids.cycleC)}`);
  await write("cycleC", `To ${link("A", ids.cycleA)}`);
  await write("self", `I am ${link("myself", ids.self)}, ${link("again", ids.self)}.`);
  await write(
    "code",
    "Inline `" + link("Orchard", ids.apples) + "` and:\n\n```markdown\n" +
      link("fencedword", ids.pears) + " [[Orchard]]\n```\n",
  );
  await write(
    "hub",
    [
      "# Planting log",
      "",
      `Alias ${link("north \\[row\\]", ids.apples)}, ${link("Orchard", ids.pears)}.`,
      `Renamed ${link("Old trellis", ids.renamed)}, binned ${link("Compost", ids.compost)}.`,
      `Missing ${link("Lost page", MISSING)}, shredded ${link("Shredded", ids.purged)}.`,
      "Unbound [[Someday greenhouse]].",
      "",
      "| Row | Note |",
      "|---|---|",
      `| 3 | ${link("Café", ids.cafe)} |`,
      "",
    ].join("\n"),
  );
  await write("compost", `Old heap near ${link("Planting log", ids.hub)} binnedword`);
  await api(`/notes/${ids.renamed}`, "PUT", { title: "New trellis" });
  await api(`/notes/${ids.compost}`, "DELETE");
  await api(`/notes/${ids.purged}`, "DELETE");
  await api(`/notes/${ids.purged}/permanent`, "DELETE");
  return ids;
}

const QUERIES = [
  "Orchard", "quincewort", "Café", "crème", "果樹園", "梨と林檎", "Яблоки", "حديقة", "trellis",
  "Someday greenhouse", "fencedword", "garden/fruit", "north", "Lost page", "shredded", "binnedword", "CRLF kept",
];
async function searchAll({ api }: Backend) {
  const found: Record<string, string[]> = {};
  for (const q of QUERIES)
    found[q] = (await api<{ _id: string }[]>(`/search?q=${encodeURIComponent(q)}`))
      .map((r) => r._id)
      .sort();
  return found;
}

// --- Export and restore -----------------------------------------------------

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function exportAll({ api }: Backend): Promise<{ at: string; notes: LibraryExportRecord[] }> {
  const job = await api("/library/exports", "POST", { includeTrash: true });
  const notes: LibraryExportRecord[] = [];
  for (let cursor: unknown = job.cursor; cursor !== null; ) {
    const page: LibraryExportPage = await api(`/library/exports/${job.id}?cursor=${cursor}`);
    notes.push(...page.notes);
    cursor = page.nextCursor;
  }
  await api(`/library/exports/${job.id}`, "DELETE");
  return { at: job.snapshotAt, notes };
}

async function importAll({ api }: Backend, library: { at: string; notes: LibraryExportRecord[] }) {
  const records = library.notes.map((n) => ({
    ...n,
    bytes: Buffer.byteLength(n.markdown),
    sha256: sha(n.markdown),
  }));
  assert.ok(records.every(fitsImportRequest), "this rehearsal only uploads batches");
  const view = await api<LibraryImportPreviewResponse>("/library/imports/preview", "POST", {
    notes: records.map(({ markdown, ...n }) => ({
      ...n,
      targets: [...new Set(parseNoteLinks(markdown).flatMap((o) => o.targetId ?? []))],
    })),
  });
  const id = randomBytes(16).toString("hex");
  const entries = await Promise.all(
    records.map(async (r) => {
      const { status, local, placeholder } = view.notes.find((n) => n.id === r.id)!;
      return {
        id: r.id,
        action: "import",
        fingerprint: await importFingerprint(r),
        bytes: r.bytes,
        upload: "batch",
        observed: { status, localId: local?.id ?? null, localUpdatedAt: local?.updatedAt ?? null, placeholder },
      };
    }),
  );
  await api("/library/imports", "POST", { id, exportedAt: library.at, receiptSeq: view.receiptSeq, entries });
  await api(`/library/imports/${id}/batches/0`, "PUT", { notes: records });
  return api<LibraryImportReceipt>(`/library/imports/${id}/commit`, "POST");
}

// --- Rehearsal --------------------------------------------------------------

const quiet = (log: string) =>
  assert.doesNotMatch(log.replace(/.*ExperimentalWarning.*\n?/g, ""), /\berror\b|SQLITE_|failed|exception/i);

async function rehearse() {
  console.log(`Older build ${oldVersion}, Node ${process.version}, stores in ${dir}\n`);
  const original = join(dir, "original.db");

  // a. Build the library, then stop without a chance to checkpoint.
  const writer = await start(oldEntry, original);
  const ids = await createLibrary(writer);
  await stop(writer, "SIGKILL");
  // Without Atlas every row stays dirty. Give some the flags a synced store
  // has, so a migration that touched them would show.
  withStore(original, (db) => {
    const names = all(db, "PRAGMA table_info(notes)").map((c) => c.name);
    const synced = names.includes("synced_version")
      ? ", synced_version = updated_at, history_version = 'token'"
      : "";
    db.exec(`UPDATE notes SET dirty = 0, embedding_pending = 0 ${synced}
      WHERE deleted = 0 AND rowid % 2 = 0`);
    db.exec(`UPDATE notes SET dirty = 0 WHERE deleted = 0 AND rowid % 3 = 0`);
    db.exec("INSERT INTO sync_state (key, value) VALUES ('last_sync_at', '1700000000000')");
  });
  const before = dump(original);
  const reader = await start(oldEntry, original);
  const foundBefore = await searchAll(reader);
  await stop(reader);
  await check("the older build leaves its own store unchanged on restart", () =>
    assert.deepEqual(dump(original), before));

  const store = join(dir, "upgraded.db");
  copyStore(original, store);
  let backend = await start(newEntry, store);
  await indexed(backend);
  const foundAfter = await searchAll(backend);
  const destination = await backend.api<unknown[]>(`/search?q=${ids.renamed}`);
  await stop(backend);
  quiet(backend.log());
  await check("first upgrade keeps every note, revision, flag and sync value", () => {
    assert.deepEqual(dump(store, before.names).rows, before.rows);
    return `${before.rows.notes.length} notes, ${before.rows.note_revisions?.length ?? 0} revisions`;
  });
  await check("first upgrade builds exact link and search indexes", () => checkIndexes(store));
  await check("search finds the same notes", () => assert.deepEqual(foundAfter, foundBefore));
  await check("search no longer matches link destinations", () => assert.deepEqual(destination, []));

  const derived = () =>
    withStore(store, (db) => ({
      links: all(db, "SELECT * FROM note_links ORDER BY source_id, ordinal"),
      state: all(db, "SELECT * FROM link_index_state ORDER BY source_id"),
      schema: all(db, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name"),
    }));
  const first = derived();
  backend = await start(newEntry, store);
  await indexed(backend);
  const foundTwice = await searchAll(backend);
  await stop(backend);
  await check("second upgrade changes nothing, derived rows and schema included", () => {
    assert.deepEqual(dump(store, before.names).rows, before.rows);
    assert.deepEqual(derived(), first);
    assert.deepEqual(foundTwice, foundBefore);
    checkIndexes(store);
  });

  // b. Export and restore into an empty profile.
  backend = await start(newEntry, store);
  const exported = await exportAll(backend);
  const hub = await backend.api(`/notes/${ids.hub}/links`);
  await stop(backend);
  const restored = join(dir, "restored.db");
  const empty = await start(newEntry, restored);
  const receipt = await importAll(empty, exported);
  await indexed(empty);
  const hubCopy = await empty.api(`/notes/${receipt.idMap[ids.hub].localId}/links`);
  await stop(empty);
  await check("a restored library matches by ID map and parsed edges", () => {
    checkIndexes(restored);
    const visible = before.rows.notes.filter((n) => !n.purge_pending);
    assert.equal(exported.notes.length, visible.length);
    const map = new Map(Object.entries(receipt.idMap).map(([from, to]) => [from, to.localId]));
    const back = new Map([...map].map(([from, to]) => [to, from]));
    assert.equal(back.size, map.size, "the map is one to one");
    const rows = withStore(restored, (db) => all(db, "SELECT * FROM notes"));
    assert.equal(rows.length, visible.length);
    for (const note of visible) {
      const copy = rows.find((r) => r.id === map.get(String(note.id)))!;
      assert.notEqual(copy.id, note.id);
      assert.equal(copy.markdown, remapNoteLinkTargets(String(note.markdown), map));
      for (const key of ["title", "tags", "notebook_id", "created_at", "deleted", "deleted_at"])
        assert.deepEqual(copy[key], note[key], `${String(note.title)}: ${key}`);
      assert.deepEqual([copy.dirty, copy.embedding_pending, copy.purge_pending], [1, 1, 0]);
    }
    // Labels and order survive; only IDs, and offsets after them, may move.
    // IDs all have 24 digits, so offsets don't move either.
    const edges = withStore(restored, storedEdges).map((e): Edge => [
      back.get(e[0])!, e[1], e[2] && back.get(e[2])!, e[3], e[4], e[5],
    ]);
    const order = (a: Edge, b: Edge) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]);
    assert.deepEqual(edges.sort(order), parsedEdges(visible));
    const placeholders = Object.entries(receipt.idMap)
      .filter(([, to]) => to.kind === "placeholder")
      .map(([from]) => from);
    assert.deepEqual(placeholders.sort(), [MISSING, ids.purged].sort());
    const states = (links: any) =>
      links.outgoing.map((o: any) => [o.label, o.target?.state ?? null, o.target?.title ?? null]);
    assert.deepEqual(states(hubCopy), states(hub));
    return `${edges.length} links, ${placeholders.length} placeholders`;
  });

  // c. Back to the older build, then forward again.
  const older = await start(oldEntry, store);
  const foundOlder = await searchAll(older);
  await check(`${oldVersion} reopens the upgraded store and finds the same notes`, () =>
    assert.deepEqual(foundOlder, foundBefore));
  const edited = await older.api<NoteReply>(`/notes/${ids.cycleA}`);
  await older.api(`/notes/${ids.cycleA}`, "PUT", {
    markdown: `Rewired to ${link("self", ids.self)} and [[Nowhere]] vermicompost`,
    expectedUpdatedAt: edited.updatedAt,
  });
  await older.api(`/notes/${ids.cycleA}`, "PUT", { markdown: "stale", expectedUpdatedAt: edited.updatedAt }, 409);
  const added = await older.api<NoteReply>("/notes", "POST", {
    title: "Written by the older build",
    markdown: `See ${link("Log", ids.hub)} espalierword`,
    tags: ["garden/new"],
  });
  await older.api(`/notes/${ids.pears}`, "DELETE");
  await older.api(`/notes/${ids.compost}/restore`, "POST");
  await older.api(`/notes/${ids.renamed}`, "PUT", { title: "Newest trellis" });
  const oldSearch: Record<string, string[]> = {};
  for (const q of ["vermicompost", "espalierword", "Newest trellis", "binnedword", "CRLF kept"])
    oldSearch[q] = (await older.api<{ _id: string }[]>(`/search?q=${encodeURIComponent(q)}`)).map((r) => r._id);
  await stop(older, "SIGKILL");
  quiet(older.log());
  const expectedSearch = {
    vermicompost: [ids.cycleA],
    espalierword: [added._id],
    "Newest trellis": [ids.renamed],
    binnedword: [ids.compost],
    "CRLF kept": [],
  };
  await check(`${oldVersion} edits, creates, trashes, restores and searches the upgraded store`, () =>
    assert.deepEqual(oldSearch, expectedSearch));
  const olderDump = dump(store, before.names);
  await check("its body edits are queued and its link rows are stale until the next upgrade", () =>
    withStore(store, (db) => {
      assert.deepEqual(
        all(db, "SELECT source_id FROM link_index_state WHERE pending = 1").map((r) => r.source_id).sort(),
        [ids.cycleA, added._id].sort(),
      );
      assert.notDeepEqual(storedEdges(db), parsedEdges(all(db, "SELECT * FROM notes")));
    }));
  const again = join(dir, "again.db");
  const stripped = join(dir, "stripped.db");
  copyStore(store, again);
  copyStore(store, stripped);
  backend = await start(newEntry, again);
  await indexed(backend);
  const newSearch: Record<string, string[]> = {};
  for (const q of Object.keys(expectedSearch))
    newSearch[q] = (await backend.api<{ _id: string }[]>(`/search?q=${encodeURIComponent(q)}`)).map((r) => r._id);
  const backlinks = await backend.api(`/notes/${ids.self}/links`);
  await stop(backend);
  quiet(backend.log());
  await check("restarting the new build repairs links and search, and keeps those edits", () => {
    checkIndexes(again);
    assert.deepEqual(dump(again, before.names), olderDump);
    assert.deepEqual(newSearch, expectedSearch);
    assert.deepEqual(
      backlinks.backlinks.map((g: any) => g.sourceId).sort(),
      [ids.self, ids.cycleA].sort(),
    );
  });

  // The same with every trigger lost, as after copying rows with a tool.
  // The older build recreates only its own FTS triggers, over raw Markdown.
  withStore(stripped, (db) => {
    for (const { name } of all(db, "SELECT name FROM sqlite_master WHERE type = 'trigger'"))
      db.exec(`DROP TRIGGER ${name}`);
  });
  const blind = await start(oldEntry, stripped);
  await blind.api(`/notes/${ids.cycleB}`, "PUT", { markdown: `Unseen ${link("Hub", ids.hub)} mulchword` });
  await stop(blind, "SIGKILL");
  backend = await start(newEntry, stripped);
  await indexed(backend);
  const unseen = await backend.api<{ _id: string }[]>("/search?q=mulchword");
  await stop(backend);
  await check("edits made while the new triggers were missing are detected too", () => {
    checkIndexes(stripped);
    assert.deepEqual(unseen.map((r) => r._id), [ids.cycleB]);
  });

  // e. Back up with the WAL files, upgrade, then go back.
  const live = join(dir, "live.db");
  copyStore(original, live);
  const last = await start(oldEntry, live);
  const recent = await last.api<NoteReply>("/notes", "POST", { title: "Only in the WAL", markdown: "walword" });
  await stop(last);
  const walBytes = existsSync(live + "-wal") ? statSync(live + "-wal").size : 0;
  const backup = join(dir, "backup.db");
  const partial = join(dir, "partial.db");
  copyStore(live, backup);
  copyStore(live, partial, [""]);
  await check("a stopped backend leaves recent notes in the WAL, so the .db file alone isn't a backup", () => {
    assert.ok(walBytes > 0, "expected a WAL file");
    const has = (path: string) =>
      withStore(path, (db) => all(db, "SELECT id FROM notes WHERE id = ?", recent._id).length);
    assert.equal(has(partial), 0);
    return `${walBytes} WAL bytes`;
  });
  const pristine = join(dir, "pristine.db");
  copyStore(backup, pristine);
  const saved = dump(pristine);
  backend = await start(newEntry, live);
  await indexed(backend);
  await backend.api("/notes", "POST", { title: "After the upgrade", markdown: "lost on rollback" });
  await stop(backend, "SIGKILL");
  copyStore(backup, live);
  const rolledBack = await start(oldEntry, live);
  const wal = await rolledBack.api<{ _id: string }[]>("/search?q=walword");
  await stop(rolledBack);
  await check("restoring the backup with its WAL returns the exact older store", () => {
    assert.deepEqual(dump(live), saved);
    assert.deepEqual(wal.map((r) => r._id), [recent._id]);
  });
  backend = await start(newEntry, live);
  await indexed(backend);
  await stop(backend);
  await check("the restored backup upgrades again", () => {
    assert.deepEqual(dump(live, saved.names).rows, saved.rows);
    return checkIndexes(live);
  });

  await rehearseKills(original);
}

// Kill the first start of the new build at different moments. The library is
// larger so that each step takes long enough to be interrupted.
async function rehearseKills(original: string) {
  const big = join(dir, "big.db");
  copyStore(original, big);
  withStore(big, (db) => {
    const insert = db.prepare(
      `INSERT INTO notes (id, title, markdown, tags, created_at, updated_at, dirty, embedding_pending)
       VALUES (?, ?, ?, '["bulk"]', ?, ?, ?, ?)`,
    );
    const id = (i: number) => (0x6c0000000000 + i).toString(16).padStart(24, "0");
    db.exec("BEGIN");
    for (let i = 0; i < 6000; i++) {
      const words = Array.from({ length: 400 }, (_, w) => "w" + ((i * 31 + w * 17) % 5000)).join(" ");
      insert.run(id(i), `Bulk ${i}`, `${words}\n${link("next", id((i + 1) % 6000))} [[Loose ${i}]]`, i, i + 1, i % 2, i % 3 ? 0 : 1);
    }
    db.exec("COMMIT");
  });
  const before = dump(big);
  const reference = join(dir, "reference.db");
  copyStore(big, reference);
  const startedAt = Date.now();
  let backend = await start(newEntry, reference);
  const openMs = Date.now() - startedAt;
  await indexed(backend);
  const totalMs = Date.now() - startedAt;
  await stop(backend);
  await check("a large library upgrades uninterrupted", () => {
    assert.deepEqual(dump(reference, before.names).rows, before.rows);
    return `${checkIndexes(reference)}; listening after ${openMs} ms, indexed after ${totalMs} ms`;
  });
  const expected = withStore(reference, storedEdges);
  const phases: Record<string, number> = {};
  await check(`${kills} hard kills during the upgrade each recover on the next start`, async () => {
    for (let i = 0; i < kills; i++) {
      const path = join(dir, "killed.db");
      copyStore(big, path);
      const { child } = launch(newEntry, path, await freePort());
      // Two thirds of the kills fall before the backend listens, while the
      // schema changes and FTS rebuild run. The rest interrupt the backfill.
      const early = Math.ceil((kills * 2) / 3);
      await delay(
        i < early
          ? (openMs * (i + 1)) / (early + 1)
          : openMs + ((totalMs - openMs) * (i - early + 1)) / (kills - early + 1),
      );
      await stop({ child }, "SIGKILL");
      const walLeft = existsSync(path + "-wal") ? statSync(path + "-wal").size : 0;
      const phase = withStore(path, (db) => {
        assert.equal(all(db, "PRAGMA integrity_check")[0].integrity_check, "ok");
        const has = (name: string) =>
          all(db, "SELECT 1 FROM sqlite_master WHERE name = ?", name).length > 0;
        if (!has("link_index_state")) return walLeft ? "during the first schema step" : "before any change";
        if (!has("notes_fts_source")) return "before the FTS rebuild committed";
        const { total, pending } = all(
          db,
          "SELECT COUNT(*) AS total, SUM(pending) AS pending FROM link_index_state",
        )[0] as { total: number; pending: number | null };
        if (total < before.rows.notes.length) return "before notes were queued";
        return pending ? (pending === total ? "queued, none indexed" : "partly indexed") : "finished";
      });
      phases[phase] = (phases[phase] ?? 0) + 1;
      assert.deepEqual(dump(path, before.names).rows, before.rows, `notes after a kill ${phase}`);
      // The older build must also open what the kill left behind.
      if (i % 3 === 0) {
        const between = join(dir, "between.db");
        copyStore(path, between);
        const older = await start(oldEntry, between);
        const hits = await older.api<unknown[]>("/search?q=w31");
        await stop(older);
        assert.ok(hits.length > 0, `${oldVersion} searches after a kill ${phase}`);
      }
      backend = await start(newEntry, path);
      await indexed(backend);
      await stop(backend);
      assert.deepEqual(dump(path, before.names).rows, before.rows);
      checkIndexes(path);
      assert.deepEqual(withStore(path, storedEdges), expected);
    }
    return Object.entries(phases).map(([phase, n]) => `${phase}: ${n}`).join(", ");
  });
}

try {
  await rehearse();
} catch (error) {
  failed++;
  console.error("Rehearsal stopped:", error);
} finally {
  for (const child of running) child.kill("SIGKILL");
  if (!keep) rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : "\nAll checks passed");
process.exitCode = failed ? 1 : 0;
