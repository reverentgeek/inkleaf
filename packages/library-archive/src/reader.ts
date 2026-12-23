/**
 * Reads a library archive without extracting anything to disk. Every entry
 * is inspected through the ZIP central directory before any body is
 * decompressed, and decompression stops at each entry's declared size, so
 * a hostile archive can't expand past the limits. Bodies are checked against
 * the manifest's `bytes` and `sha256` and must be well-formed UTF-8.
 *
 * Rejected: ZIP64, multi-disk and encrypted archives, compression other than
 * stored or DEFLATE, symlinks, absolute or traversing paths, backslashes,
 * names not marked as UTF-8 or not valid UTF-8, duplicate paths after NFC
 * normalization and case folding, overlapping or out-of-range entries, more
 * entries than the note limit allows, expanded totals over the body limit,
 * compression ratios above what DEFLATE can produce, a missing or invalid
 * manifest, listed bodies without an entry and entries the manifest doesn't
 * list.
 */
import { Inflate } from "fflate";
import {
  LIBRARY_ARCHIVE_LIMITS,
  MANIFEST_PATH,
  NOTES_DIRECTORY,
  pathKey,
  validateLibraryManifest,
  verifyNoteBody,
  type LibraryManifest,
  type ManifestIssue,
} from "./index.js";
import { utf8DecodeExact } from "./import.js";

/** Largest `manifest.json`, uncompressed. Export applies the same limit. */
export const MAX_MANIFEST_BYTES = LIBRARY_ARCHIVE_LIMITS.maxManifestBytes;

/**
 * Largest archive file. A stored (uncompressed) archive at the body limit,
 * plus headers and the manifest, fits.
 */
export const MAX_ARCHIVE_BYTES = LIBRARY_ARCHIVE_LIMITS.maxBodyBytes + 64 * 1024 * 1024;

/**
 * Expanded bytes per compressed byte. DEFLATE can't exceed about 1,032:1,
 * so a larger declared ratio means the sizes are lying. Checked for entries
 * over 64 KiB.
 */
export const MAX_COMPRESSION_RATIO = 1100;

/** Entries: one per note, the manifest and an optional `notes/` folder. */
export const MAX_ARCHIVE_ENTRIES = LIBRARY_ARCHIVE_LIMITS.maxNotes + 2;

export interface ArchiveEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  /** Offset of the local header. */
  offset: number;
  /** Offset of the compressed data. */
  dataStart: number;
  directory: boolean;
}

export class ArchiveFormatError extends Error {
  constructor(readonly issues: ManifestIssue[]) {
    super(issues[0]?.message ?? "Invalid archive");
    this.name = "ArchiveFormatError";
  }
}

const issue = (at: string, message: string): ManifestIssue => ({ at, message });
const fail = (at: string, message: string): never => {
  throw new ArchiveFormatError([issue(at, message)]);
};

function u16(b: Uint8Array, o: number) {
  return b[o] | (b[o + 1] << 8);
}
function u32(b: Uint8Array, o: number) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

let CRC_TABLE: Uint32Array | null = null;
/** CRC-32 as ZIP stores it. */
export function crc32(data: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++)
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Why an entry name is unsafe to resolve against any folder, or null. */
export function unsafeEntryName(name: string): string | null {
  if (!name) return "has an empty name";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "contains control characters";
  if (name.includes("\\")) return "contains a backslash";
  if (name.startsWith("/")) return "is an absolute path";
  if (/^[A-Za-z]:/.test(name)) return "starts with a drive letter";
  const parts = name.split("/");
  const trailing = name.endsWith("/") ? parts.slice(0, -1) : parts;
  if (trailing.some((p) => p === "." || p === ".."))
    return "contains a . or .. path segment";
  if (trailing.some((p) => p === "")) return "contains an empty path segment";
  return null;
}

/**
 * List entries through the central directory with every structural check,
 * without decompressing anything. Throws `ArchiveFormatError`.
 */
export function listArchiveEntries(zip: Uint8Array): ArchiveEntry[] {
  if (zip.length > MAX_ARCHIVE_BYTES)
    fail("archive", `is larger than ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`);
  if (zip.length < 22) fail("archive", "isn’t a ZIP file");
  // End of central directory: the last 22 bytes plus a comment of up to 64 KiB.
  let eocd = -1;
  for (let o = zip.length - 22; o >= Math.max(0, zip.length - 22 - 0xffff); o--) {
    if (u32(zip, o) === 0x06054b50 && o + 22 + u16(zip, o + 20) === zip.length) {
      eocd = o;
      break;
    }
  }
  if (eocd < 0) fail("archive", "isn’t a ZIP file");
  if (eocd >= 20 && u32(zip, eocd - 20) === 0x07064b50)
    fail("archive", "uses ZIP64, which format v1 never needs");
  if (u16(zip, eocd + 4) !== 0 || u16(zip, eocd + 6) !== 0)
    fail("archive", "spans several disks");
  const count = u16(zip, eocd + 10);
  if (u16(zip, eocd + 8) !== count) fail("archive", "spans several disks");
  const cdSize = u32(zip, eocd + 12);
  const cdOffset = u32(zip, eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
    fail("archive", "uses ZIP64, which format v1 never needs");
  if (count > MAX_ARCHIVE_ENTRIES)
    fail("archive", `has more than ${MAX_ARCHIVE_ENTRIES.toLocaleString("en-US")} entries`);
  if (cdOffset + cdSize > eocd) fail("archive", "has a damaged central directory");

  const entries: ArchiveEntry[] = [];
  const names: Uint8Array[] = [];
  const keys = new Set<string>();
  let expanded = 0;
  let o = cdOffset;
  for (let i = 0; i < count; i++) {
    if (o + 46 > eocd || u32(zip, o) !== 0x02014b50)
      fail("archive", "has a damaged central directory");
    const madeBy = u16(zip, o + 4);
    const flags = u16(zip, o + 8);
    const method = u16(zip, o + 10);
    const crc = u32(zip, o + 16);
    const compressedSize = u32(zip, o + 20);
    const uncompressedSize = u32(zip, o + 24);
    const nameLength = u16(zip, o + 28);
    const extraLength = u16(zip, o + 30);
    const commentLength = u16(zip, o + 32);
    const disk = u16(zip, o + 34);
    const external = u32(zip, o + 38);
    const offset = u32(zip, o + 42);
    const nameBytes = zip.subarray(o + 46, o + 46 + nameLength);
    o += 46 + nameLength + extraLength + commentLength;
    if (o > eocd) fail("archive", "has a damaged central directory");
    const label = `entry ${i + 1}`;
    if (!(flags & 0x800) && nameBytes.some((b) => b >= 0x80))
      fail(label, "has a name that isn’t marked as UTF-8");
    const name = utf8DecodeExact(nameBytes);
    if (name === null) fail(label, "has a name that isn’t valid UTF-8");
    const at = name as string;
    const unsafe = unsafeEntryName(at);
    if (unsafe) fail(at, unsafe);
    if (disk !== 0) fail(at, "spans several disks");
    if (flags & 0x41) fail(at, "is encrypted");
    if (method !== 0 && method !== 8) fail(at, "uses an unsupported compression method");
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      offset === 0xffffffff
    )
      fail(at, "uses ZIP64, which format v1 never needs");
    const host = madeBy >> 8;
    const mode = (external >>> 16) & 0o170000;
    if (host === 3 && mode === 0o120000) fail(at, "is a symbolic link");
    const directory = at.endsWith("/");
    if (directory) {
      if (at !== NOTES_DIRECTORY || uncompressedSize !== 0)
        fail(at, "isn’t part of the archive format");
    } else if (host === 3 && mode !== 0 && mode !== 0o100000)
      fail(at, "isn’t a regular file");
    if (method === 0 && compressedSize !== uncompressedSize)
      fail(at, "has inconsistent sizes");
    if (
      uncompressedSize > 64 * 1024 &&
      uncompressedSize > Math.max(compressedSize, 1) * MAX_COMPRESSION_RATIO
    )
      fail(at, "declares a compression ratio no real archive has");
    expanded += uncompressedSize;
    if (expanded > LIBRARY_ARCHIVE_LIMITS.maxBodyBytes + MAX_MANIFEST_BYTES)
      fail("archive", "expands beyond the library size limit");
    const key = pathKey(at);
    if (keys.has(key)) fail(at, "appears twice (after Unicode normalization and case folding)");
    keys.add(key);

    entries.push({
      name: at,
      method,
      compressedSize,
      uncompressedSize,
      crc32: crc,
      offset,
      dataStart: -1,
      directory,
    });
    names.push(nameBytes);
  }
  // Every size in the directory passed. Now the local headers must agree.
  entries.forEach((entry, k) => {
    const { name: at, offset, compressedSize } = entry;
    const nameBytes = names[k];
    if (offset + 30 > cdOffset || u32(zip, offset) !== 0x04034b50)
      fail(at, "has a damaged local header");
    const localNameLength = u16(zip, offset + 26);
    const localExtra = u16(zip, offset + 28);
    const localName = zip.subarray(offset + 30, offset + 30 + localNameLength);
    if (
      localNameLength !== nameBytes.length ||
      !localName.every((b, i) => b === nameBytes[i])
    )
      fail(at, "has a local name that differs from the directory");
    if (u16(zip, offset + 6) & 0x41) fail(at, "is encrypted");
    entry.dataStart = offset + 30 + localNameLength + localExtra;
    if (entry.dataStart + compressedSize > cdOffset) fail(at, "extends past its data");
  });
  // Entries must not share bytes: overlapping data is a decompression bomb.
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  for (let k = 1; k < sorted.length; k++) {
    const prev = sorted[k - 1];
    if (prev.dataStart + prev.compressedSize > sorted[k].offset)
      fail(sorted[k].name, "overlaps another entry");
  }
  return entries;
}

/**
 * Decompress one entry, stopping as soon as output would exceed its
 * declared size. Throws `ArchiveFormatError`.
 */
export function inflateEntry(zip: Uint8Array, entry: ArchiveEntry): Uint8Array {
  const data = zip.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  if (entry.method === 0) return data.slice();
  const out = new Uint8Array(entry.uncompressedSize);
  let length = 0;
  let over = false;
  let ended = false;
  const inflater = new Inflate((chunk, final) => {
    if (over) return;
    if (length + chunk.length > out.length) {
      over = true;
      return;
    }
    out.set(chunk, length);
    length += chunk.length;
    if (final) ended = true;
  });
  // Small pushes bound the memory one push can expand into.
  const step = 16 * 1024;
  try {
    if (!data.length) inflater.push(new Uint8Array(0), true);
    for (let i = 0; i < data.length && !over; i += step)
      inflater.push(data.subarray(i, i + step), i + step >= data.length);
  } catch {
    fail(entry.name, "can’t be decompressed");
  }
  if (over) fail(entry.name, "expands beyond its declared size");
  if (!ended || length !== entry.uncompressedSize)
    fail(entry.name, "is shorter than its declared size");
  return out;
}

export interface ArchiveReadOptions {
  signal?: { aborted: boolean };
  /** Called after each body. */
  onProgress?: (done: number, total: number) => void;
  /** Awaited between bodies so a UI thread stays responsive. */
  pause?: () => Promise<void>;
}

export interface ArchiveContents {
  manifest: LibraryManifest;
  /** Verified body bytes by note ID. */
  bodies: Map<string, Uint8Array>;
}

export class ArchiveReadCancelled extends Error {}

/**
 * Read and verify a whole archive: entries, manifest, then each body's size,
 * SHA-256 and UTF-8. Throws `ArchiveFormatError` with specific issues (at
 * most 50), or `ArchiveReadCancelled`.
 */
export async function readLibraryArchive(
  zip: Uint8Array,
  options: ArchiveReadOptions = {},
): Promise<ArchiveContents> {
  const entries = listArchiveEntries(zip);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const manifestEntry = byName.get(MANIFEST_PATH);
  if (!manifestEntry) fail(MANIFEST_PATH, "is missing");
  const me = manifestEntry as ArchiveEntry;
  if (me.uncompressedSize > MAX_MANIFEST_BYTES)
    fail(MANIFEST_PATH, `is larger than ${MAX_MANIFEST_BYTES / 1024 / 1024} MB`);
  const manifestBytes = inflateEntry(zip, me);
  if (crc32(manifestBytes) !== me.crc32) fail(MANIFEST_PATH, "is damaged (CRC mismatch)");
  const text = utf8DecodeExact(manifestBytes);
  if (text === null) fail(MANIFEST_PATH, "isn’t valid UTF-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text as string);
  } catch {
    fail(MANIFEST_PATH, "isn’t valid JSON");
  }
  const validation = validateLibraryManifest(parsed);
  if (!validation.ok) throw new ArchiveFormatError(validation.issues);
  const manifest = validation.manifest;

  const issues: ManifestIssue[] = [];
  const listed = new Set(manifest.notes.map((n) => n.path));
  for (const e of entries)
    if (e.name !== MANIFEST_PATH && !e.directory && !listed.has(e.name))
      issues.push(issue(e.name, "isn’t listed in the manifest"));
  for (const note of manifest.notes) {
    const e = byName.get(note.path);
    if (!e || e.directory)
      issues.push({ at: note.path, message: "is missing from the archive", noteId: note.id, noteTitle: note.title });
    else if (e.uncompressedSize !== note.bytes)
      issues.push({
        at: note.path,
        message: `has ${e.uncompressedSize} bytes, but the manifest lists ${note.bytes}`,
        noteId: note.id,
        noteTitle: note.title,
      });
  }
  if (issues.length) throw new ArchiveFormatError(issues.slice(0, 50));

  const bodies = new Map<string, Uint8Array>();
  let done = 0;
  for (const note of manifest.notes) {
    if (options.signal?.aborted) throw new ArchiveReadCancelled("cancelled");
    let body: Uint8Array;
    try {
      body = inflateEntry(zip, byName.get(note.path)!);
    } catch (error) {
      if (error instanceof ArchiveFormatError)
        throw new ArchiveFormatError(
          error.issues.map((i) => ({ ...i, noteId: note.id, noteTitle: note.title })),
        );
      throw error;
    }
    const problem = await verifyNoteBody(note, body);
    if (problem) throw new ArchiveFormatError([problem]);
    if (utf8DecodeExact(body) === null)
      throw new ArchiveFormatError([
        { at: note.path, message: "isn’t valid UTF-8", noteId: note.id, noteTitle: note.title },
      ]);
    bodies.set(note.id, body);
    options.onProgress?.(++done, manifest.notes.length);
    await options.pause?.();
  }
  return { manifest, bodies };
}
