import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { Zip, ZipDeflate, zipSync, type Zippable } from "fflate";
import {
  LIBRARY_ARCHIVE_FORMAT,
  LIBRARY_ARCHIVE_LIMITS,
  LIBRARY_ARCHIVE_VERSION,
  MANIFEST_PATH,
  IMPORT_CHUNK_BYTES,
  MAX_NOTE_BYTES,
  bodyDigest,
  decodeNoteRequest,
  encodeNoteRequest,
  importChunkCount,
  importChunkLength,
  importFingerprint,
  manifestEntry,
  manifestNoteBytes,
  serializeManifest,
  utf8DecodeExact,
  utf8Encode,
  type LibraryExportRecord,
  type LibraryManifest,
} from "../src/index.js";
import {
  ArchiveFormatError,
  MAX_ARCHIVE_ENTRIES,
  crc32,
  inflateEntry,
  listArchiveEntries,
  readLibraryArchive,
  unsafeEntryName,
} from "../src/reader.js";
import { libraryRoundTripFixtures } from "../src/fixtures.js";

const id = (n: number) => n.toString(16).padStart(24, "0");
const enc = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));

function record(n: number, markdown: string, extra: Partial<LibraryExportRecord> = {}): LibraryExportRecord {
  return {
    id: id(n),
    title: `Note ${n}`,
    markdown,
    tags: [],
    notebookId: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: null,
    ...extra,
  };
}

async function build(
  records: LibraryExportRecord[],
  edit: (manifest: LibraryManifest, files: Zippable) => void = () => {},
  includesTrash = true,
): Promise<Uint8Array> {
  const files: Zippable = {};
  const notes = [];
  for (const r of records) {
    const body = enc(r.markdown);
    const entry = manifestEntry(r, await bodyDigest(body));
    files[entry.path] = body;
    notes.push(entry);
  }
  const manifest: LibraryManifest = {
    format: LIBRARY_ARCHIVE_FORMAT,
    version: LIBRARY_ARCHIVE_VERSION,
    exportedAt: "2026-12-21T12:00:00.000Z",
    includesTrash,
    notes,
  };
  edit(manifest, files);
  files[MANIFEST_PATH] = enc(serializeManifest(manifest));
  return zipSync(files, { level: 6 });
}

async function rejects(zip: Uint8Array, pattern: RegExp) {
  await assert.rejects(readLibraryArchive(zip), (error: unknown) => {
    assert.ok(error instanceof ArchiveFormatError, String(error));
    const text = error.issues.map((i) => `${i.at} ${i.message}`).join("\n");
    assert.match(text, pattern);
    return true;
  });
}

// Offsets of every central directory header, in order.
function centralHeaders(zip: Uint8Array): number[] {
  const view = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = view.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let o = view.readUInt32LE(eocd + 16);
  const out: number[] = [];
  for (let i = 0; i < view.readUInt16LE(eocd + 10); i++) {
    out.push(o);
    o += 46 + view.readUInt16LE(o + 28) + view.readUInt16LE(o + 30) + view.readUInt16LE(o + 32);
  }
  return out;
}
function centralName(zip: Uint8Array, o: number) {
  const view = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  return view.subarray(o + 46, o + 46 + view.readUInt16LE(o + 28)).toString("utf8");
}
function patch(zip: Uint8Array, name: string, apply: (view: Buffer, central: number) => void) {
  const copy = new Uint8Array(zip);
  const view = Buffer.from(copy.buffer);
  const o = centralHeaders(copy).find((h) => centralName(copy, h) === name);
  assert.ok(o !== undefined, name);
  apply(view, o);
  return copy;
}

test("a valid archive reads back every exact body", async () => {
  const records = libraryRoundTripFixtures.map((f, i) =>
    record(i + 1, f.markdown, { title: f.title, tags: f.tags }),
  );
  // A BOM and CRLF survive exactly.
  records.push(record(99, "\ufeffBOM first\r\n"));
  const contents = await readLibraryArchive(await build(records));
  for (const r of records)
    assert.deepEqual(Buffer.from(contents.bodies.get(r.id)!), Buffer.from(r.markdown), r.title);
  assert.equal(utf8DecodeExact(contents.bodies.get(id(99))!), "\ufeffBOM first\r\n");
});

test("unsafe entry names are rejected", () => {
  for (const name of ["../evil.md", "notes/../x.md", "/abs.md", "C:/x.md", "notes\\x.md", "notes//x.md", "./x", "a\u0000b"])
    assert.ok(unsafeEntryName(name), name);
  assert.equal(unsafeEntryName("notes/A--" + id(1) + ".md"), null);
});

test("structural problems are reported before any body is read", async () => {
  const good = record(1, "Body\n");
  await rejects(await build([good], (_m, f) => (f["../escape.md"] = enc("x"))), /\.\. path segment/);
  await rejects(await build([good], (_m, f) => (f["/etc/passwd"] = enc("x"))), /absolute path/);
  await rejects(await build([good], (_m, f) => (f["notes/extra.md"] = enc("x"))), /isn’t listed in the manifest/);
  await rejects(await build([good], (m) => (m.notes[0].path = m.notes[0].path.replace("Note 1", "Other"))), /missing from the archive|isn’t listed/);
  await rejects(await build([good], (_m, f) => delete f[Object.keys(f)[0]]), /missing from the archive/);
  // Case-folded duplicates.
  await rejects(
    await build([good], (m, f) => (f[m.notes[0].path.toUpperCase()] = enc("x"))),
    /appears twice/,
  );
  // A symbolic link.
  await rejects(
    await build([good], (_m, f) => (f["notes/link"] = [enc("/etc/passwd"), { os: 3, attrs: (0o120777 << 16) >>> 0 }])),
    /symbolic link/,
  );
  // No manifest at all.
  await rejects(zipSync({ "notes/a.md": enc("x") }), /manifest\.json is missing/);
  // Not a ZIP.
  await rejects(enc("plain text, not an archive"), /isn’t a ZIP file/);
});

test("manifest problems surface with the validator's issues", async () => {
  const good = record(1, "Body\n");
  await rejects(await build([good], (m) => ((m as { version: number }).version = 2)), /newer than this app supports/);
  await rejects(await build([good, record(2, "x")], (m) => (m.notes[1].id = m.notes[0].id)), /duplicate/);
  await rejects(await build([good], (m) => (m.notes[0].updatedAt = "2026-02-30T00:00:00.000Z")), /ISO 8601/);
  await rejects(
    await build([record(1, "x", { deletedAt: "2026-01-03T00:00:00.000Z" })], () => {}, false),
    /must be null when includesTrash is false/,
  );
  await rejects(zipSync({ [MANIFEST_PATH]: enc("{not json") }), /isn’t valid JSON/);
  await rejects(zipSync({ [MANIFEST_PATH]: new Uint8Array([0x7b, 0xff, 0x7d]) }), /isn’t valid UTF-8/);
});

test("body digests, sizes and UTF-8 are verified", async () => {
  await rejects(await build([record(1, "Body\n")], (m) => (m.notes[0].sha256 = "0".repeat(64))), /SHA-256/);
  // Malformed UTF-8 with a matching digest.
  const raw = new Uint8Array([0x41, 0xff, 0x42]);
  const zip = await build([record(1, "ABC")], (m, f) => {
    f[m.notes[0].path] = raw;
    m.notes[0].sha256 = createHash("sha256").update(raw).digest("hex");
  });
  await rejects(zip, /isn’t valid UTF-8/);
  // The directory's size must match the manifest before decompressing.
  await rejects(await build([record(1, "Body\n")], (m) => (m.notes[0].bytes = 4)), /has 5 bytes, but the manifest lists 4/);
});

test("names must be marked and valid UTF-8", async () => {
  const zip = await build([record(1, "Body\n")], (_m, f) => (f["notes/Xa.md"] = enc("x")));
  // Turn the ASCII name into a Latin-1 byte without the UTF-8 flag.
  const latin = patch(zip, "notes/Xa.md", (view, o) => {
    view[o + 46 + 6] = 0xe9;
    const local = view.readUInt32LE(o + 42);
    view[local + 30 + 6] = 0xe9;
  });
  await rejects(latin, /isn’t marked as UTF-8/);
  const utf = await build([record(1, "Body\n")], (_m, f) => (f["notes/éa.md"] = enc("x")));
  const broken = patch(utf, "notes/éa.md", (view, o) => {
    view[o + 46 + 6] = 0xff;
    const local = view.readUInt32LE(o + 42);
    view[local + 30 + 6] = 0xff;
  });
  await rejects(broken, /isn’t valid UTF-8/);
});

test("encryption, methods, ZIP64, entry counts, ratios and overlaps are refused", async () => {
  const zip = await build([record(1, "Body ".repeat(20000)), record(2, "Second\n")]);
  const [first, second] = centralHeaders(zip).map((o) => centralName(zip, o));
  await rejects(patch(zip, first, (v, o) => v.writeUInt16LE(v.readUInt16LE(o + 8) | 1, o + 8)), /encrypted/);
  await rejects(patch(zip, first, (v, o) => v.writeUInt16LE(12, o + 10)), /unsupported compression/);
  await rejects(patch(zip, first, (v, o) => v.writeUInt32LE(0xffffffff, o + 24)), /ZIP64/);
  await rejects(
    patch(zip, first, (v, o) => v.writeUInt32LE(v.readUInt32LE(o + 20) * 2000, o + 24)),
    /compression ratio/,
  );
  // The first entry's data claims the second entry's bytes.
  const sorted = centralHeaders(zip)
    .map((o) => ({ o, name: centralName(zip, o), offset: Buffer.from(zip).readUInt32LE(o + 42) }))
    .sort((a, b) => a.offset - b.offset);
  await rejects(
    patch(zip, sorted[0].name, (v, o) => v.writeUInt32LE(sorted[1].offset - sorted[0].offset, o + 20)),
    /overlaps another entry|extends past/,
  );
  // Too many entries, declared in the end record.
  const eocd = Buffer.from(zip).lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const many = new Uint8Array(zip);
  Buffer.from(many.buffer).writeUInt16LE(MAX_ARCHIVE_ENTRIES + 1, eocd + 8);
  Buffer.from(many.buffer).writeUInt16LE(MAX_ARCHIVE_ENTRIES + 1, eocd + 10);
  await rejects(many, /more than/);
  assert.ok(second);
});

test("expanded totals over the library limit are refused from the directory alone", () => {
  // Two directory records that each declare 200 MB, with no data behind them.
  const name = enc("notes/a.md");
  const records: Buffer[] = [];
  for (const n of [name, enc("notes/b.md")]) {
    const h = Buffer.alloc(46 + n.length);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(8, 10);
    h.writeUInt32LE(200 * 1024 * 1024, 20);
    h.writeUInt32LE(200 * 1024 * 1024, 24);
    h.writeUInt16LE(n.length, 28);
    Buffer.from(n).copy(h, 46);
    records.push(h);
  }
  const cd = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(2, 8);
  end.writeUInt16LE(2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(0, 16);
  const zip = new Uint8Array(Buffer.concat([cd, end]));
  assert.throws(() => listArchiveEntries(zip), /expands beyond the library size limit/);
});

test("decompression stops at the declared size", async () => {
  const zip = await build([record(1, "x".repeat(100_000))]);
  const entry = listArchiveEntries(zip).find((e) => e.name !== MANIFEST_PATH)!;
  assert.equal(inflateEntry(zip, entry).length, 100_000);
  assert.throws(() => inflateEntry(zip, { ...entry, uncompressedSize: 1000 }), /expands beyond its declared size/);
  assert.throws(() => inflateEntry(zip, { ...entry, uncompressedSize: 200_000 }), /shorter than its declared size/);
});

test("CRC-32 matches the ZIP checksum", async () => {
  const zip = await build([record(1, "Body\n")]);
  const manifest = listArchiveEntries(zip).find((e) => e.name === MANIFEST_PATH)!;
  assert.equal(crc32(inflateEntry(zip, manifest)), manifest.crc32);
});

test("cancellation stops between bodies", async () => {
  const zip = await build([record(1, "a"), record(2, "b")]);
  const signal = { aborted: false };
  await assert.rejects(
    readLibraryArchive(zip, { signal, onProgress: () => (signal.aborted = true) }),
    /cancelled/,
  );
});

test("chunk math covers every byte exactly once", () => {
  for (const bytes of [1, IMPORT_CHUNK_BYTES - 1, IMPORT_CHUNK_BYTES, IMPORT_CHUNK_BYTES + 1, 5_308_000, MAX_NOTE_BYTES]) {
    const count = importChunkCount(bytes);
    let total = 0;
    for (let i = 0; i < count; i++) {
      const length = importChunkLength(bytes, i);
      assert.ok(length > 0 && length <= IMPORT_CHUNK_BYTES);
      total += length;
    }
    assert.equal(total, bytes);
    assert.equal(importChunkLength(bytes, count), -1);
    assert.equal(importChunkLength(bytes, -1), -1);
  }
});

test("fingerprints cover content, metadata and trash state, not modification times", async () => {
  const base = {
    id: id(1),
    sha256: "a".repeat(64),
    title: "Orchard",
    tags: ["garden"],
    notebookId: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null as string | null,
  };
  const f = await importFingerprint(base);
  assert.match(f, /^[0-9a-f]{64}$/);
  assert.equal(await importFingerprint({ ...base }), f);
  for (const change of [
    { id: id(2) },
    { sha256: "b".repeat(64) },
    { title: "orchard" },
    { tags: [] },
    { notebookId: "other" },
    { createdAt: "2026-01-01T00:00:00.001Z" },
    { deletedAt: "2026-02-01T00:00:00.000Z" },
  ])
    assert.notEqual(await importFingerprint({ ...base, ...change }), f, JSON.stringify(change));
  assert.equal(
    await importFingerprint({ ...base, deletedAt: "2026-02-01T00:00:00.000Z" }),
    await importFingerprint({ ...base, deletedAt: "2027-02-01T00:00:00.000Z" }),
  );
});

test("note requests frame metadata and exact bytes", () => {
  const body = enc("\ufeffCafé\r\n😀");
  const framed = encodeNoteRequest({ title: "T\n\"q\"", tags: ["a"], expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }, body);
  const decoded = decodeNoteRequest(framed);
  assert.ok(decoded.ok);
  assert.equal(decoded.markdown, "\ufeffCafé\r\n😀");
  assert.deepEqual(decoded.metadata, { title: "T\n\"q\"", tags: ["a"], expectedUpdatedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(decodeNoteRequest(framed.subarray(0, framed.length - 1)).ok, false);
  assert.equal(decodeNoteRequest(enc("no newline")).ok, false);
  assert.equal(decodeNoteRequest(enc("[1]\n")).ok, false);
  const bad = encodeNoteRequest({}, new Uint8Array([0xff]));
  assert.equal(decodeNoteRequest(bad).ok, false);
  // utf8Encode agrees with Buffer, including lone surrogates.
  for (const s of ["", "abc", "é", "😀", "\ud800x", "x\udc00"])
    assert.deepEqual(Buffer.from(utf8Encode(s)), Buffer.from(s, "utf8"), JSON.stringify(s));
});

test("export can size a manifest exactly, and the reader accepts it up to the shared limit", async () => {
  const max = LIBRARY_ARCHIVE_LIMITS.maxManifestBytes;
  const digest = await bodyDigest(enc("x"));
  const shape = (notes: LibraryManifest["notes"]): LibraryManifest => ({
    format: LIBRARY_ARCHIVE_FORMAT,
    version: LIBRARY_ARCHIVE_VERSION,
    exportedAt: "2026-12-21T12:00:00.000Z",
    includesTrash: true,
    notes,
  });
  const size = (m: LibraryManifest) => Buffer.byteLength(serializeManifest(m));
  const entries = [
    record(1, "x"),
    record(2, "x", { title: "果樹園 \"q\"\n\u0001\ud800", tags: ["a", "é/ü", ""] }),
    record(3, "x", { deletedAt: "2026-01-03T00:00:00.000Z" }),
  ].map((r) => manifestEntry(r, digest));
  // The running total misses only the two line breaks around the list.
  for (let n = 1; n <= entries.length; n++) {
    const notes = entries.slice(0, n);
    const sum = notes.reduce((total, note) => total + manifestNoteBytes(note), 0);
    assert.equal(size(shape(notes)) - size(shape([])) - sum, 2, `${n} notes`);
  }

  // One byte decides, and the ratio check doesn't refuse repetitive metadata.
  const empty = size(shape([manifestEntry(record(1, "x", { tags: [""] }), digest)]));
  const padded = (extra: number) =>
    build([record(1, "x", { tags: ["t".repeat(max - empty + extra)] })]);
  assert.equal((await readLibraryArchive(await padded(0))).manifest.notes.length, 1);
  await rejects(await padded(1), /manifest\.json is larger than 32 MB/);
});

test("the most compressible body export can stream passes the ratio check", () => {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  const file = new ZipDeflate("notes/a.md", { level: 6 });
  zip.add(file);
  file.push(new Uint8Array(32 * 1024 * 1024).fill(0x61), true);
  zip.end();
  const [entry] = listArchiveEntries(new Uint8Array(Buffer.concat(chunks)));
  assert.equal(entry.uncompressedSize, 32 * 1024 * 1024);
});
