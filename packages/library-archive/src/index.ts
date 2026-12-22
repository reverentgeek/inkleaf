/**
 * Inkleaf library archive, format v1.
 *
 * One ZIP holds `manifest.json` and one UTF-8 Markdown body per note under
 * `notes/`. The manifest stores all metadata once, including each body's byte
 * length and SHA-256. Bodies are the exact bytes SQLite holds, with no
 * frontmatter and no whitespace normalization. Manifest IDs are
 * authoritative. The filename only locates the body and helps people
 * browsing the unzipped folder. `manifest.json` is the last entry, so readers
 * must locate entries through the ZIP central directory.
 *
 * The export (Express plus the webview) and a later import share this module,
 * so both sides validate the same contract.
 */

export const LIBRARY_ARCHIVE_FORMAT = "inkleaf-library";
export const LIBRARY_ARCHIVE_VERSION = 1;
export const MANIFEST_PATH = "manifest.json";
export const NOTES_DIRECTORY = "notes/";

/**
 * Limits for one archive. Measured in Chromium on a synthetic library:
 * 2,000 notes (11.5 MB) zipped in about 0.6 s and 277 MB in about 9 s, with
 * under 150 MB of transient JS heap. See docs/library-export.md.
 */
export const LIBRARY_ARCHIVE_LIMITS = {
  /** Notes per archive. Far below the 65,535-entry ZIP limit without ZIP64. */
  maxNotes: 10_000,
  /** Total UTF-8 bytes of all note bodies. */
  maxBodyBytes: 256 * 1024 * 1024,
  /** UTF-8 bytes in a filename stem, before `--<id>.md`. */
  maxStemBytes: 100,
} as const;

/** One note as it appears in `manifest.json`. */
export interface LibraryManifestNote {
  id: string;
  path: string;
  /** UTF-8 length of the body entry. */
  bytes: number;
  /** Lowercase hex SHA-256 of the exact body bytes. */
  sha256: string;
  title: string;
  tags: string[];
  notebookId: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface LibraryManifest {
  format: typeof LIBRARY_ARCHIVE_FORMAT;
  version: typeof LIBRARY_ARCHIVE_VERSION;
  exportedAt: string;
  includesTrash: boolean;
  notes: LibraryManifestNote[];
}

/** A saved note as the export API returns it, including its exact body. */
export interface LibraryExportRecord {
  id: string;
  title: string;
  markdown: string;
  tags: string[];
  notebookId: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/**
 * Express parses JSON requests with `express.json({ limit: "5mb" })`, which
 * body-parser counts as 5,242,880 bytes of decoded request body.
 */
export const IMPORT_REQUEST_LIMIT_BYTES = 5 * 1024 * 1024;

/** One note in an import batch: the exported record plus its body digest. */
export interface LibraryImportNote extends LibraryExportRecord {
  bytes: number;
  sha256: string;
}

/**
 * JSON body of `PUT /api/library/imports/:id/batches/:number`. The job ID and
 * batch number travel in the URL, so a batch holding one note is the smallest
 * request that can carry it, and that request must fit the Express limit.
 */
export interface LibraryImportBatch {
  notes: LibraryImportNote[];
}

/** Spare bytes on top of the exact one-note envelope. */
export const IMPORT_RESERVE_MARGIN_BYTES = 64;

/**
 * Bytes a one-note batch adds around the note's record: the `{"notes":[...]}`
 * wrapper and the `bytes` and `sha256` members. `bytes` is sized at
 * `maxBodyBytes`, the largest value the validator accepts. Member order
 * doesn't change the length.
 */
export const IMPORT_BATCH_ENVELOPE_BYTES = (() => {
  const record: LibraryExportRecord = {
    id: "0".repeat(24),
    title: "",
    markdown: "",
    tags: [],
    notebookId: "default",
    createdAt: "1970-01-01T00:00:00.000Z",
    updatedAt: "1970-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  const batch: LibraryImportBatch = {
    notes: [
      {
        ...record,
        bytes: LIBRARY_ARCHIVE_LIMITS.maxBodyBytes,
        sha256: "0".repeat(64),
      },
    ],
  };
  return JSON.stringify(batch).length - JSON.stringify(record).length;
})();

/** Room an import request needs beyond the note's own record. */
export const IMPORT_ENVELOPE_RESERVE_BYTES =
  IMPORT_BATCH_ENVELOPE_BYTES + IMPORT_RESERVE_MARGIN_BYTES;

/**
 * Bytes a note needs in an import request: its UTF-8 `JSON.stringify` length
 * plus the envelope reserve. JSON escaping counts, so line breaks, quotes and
 * backslashes take two bytes and other control characters six. The export
 * warning and the importer share this rule.
 */
export function importRequestBytes(note: LibraryExportRecord): number {
  const record: LibraryExportRecord = {
    id: note.id,
    title: note.title,
    markdown: note.markdown,
    tags: note.tags,
    notebookId: note.notebookId,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    deletedAt: note.deletedAt,
  };
  return utf8ByteLength(JSON.stringify(record)) + IMPORT_ENVELOPE_RESERVE_BYTES;
}

/** Whether a note fits in one import request under the Express limit. */
export function fitsImportRequest(note: LibraryExportRecord): boolean {
  return importRequestBytes(note) <= IMPORT_REQUEST_LIMIT_BYTES;
}

/** A note in an export snapshot too large to import again. */
export interface OversizedNote {
  id: string;
  title: string;
  /** UTF-8 length of the body. */
  bodyBytes: number;
  /** `importRequestBytes` for the note. */
  requestBytes: number;
}

/**
 * Notes that exceed `IMPORT_REQUEST_LIMIT_BYTES` under `importRequestBytes`.
 * They're still exported.
 */
export interface ImportSizeReport {
  count: number;
  /** Every oversized note ID, sorted, to compare a preflight with a job. */
  ids: string[];
  /** At most 50 notes for display, largest request first. */
  notes: OversizedNote[];
}

/** `GET /api/library/preflight?includeTrash=` response. Read-only. */
export interface LibraryExportPreflight {
  includesTrash: boolean;
  tooLargeToImport: ImportSizeReport;
}

/** Whether two reports name the same oversized notes. */
export function sameOversizedNotes(
  a: ImportSizeReport,
  b: ImportSizeReport,
): boolean {
  return (
    a.count === b.count &&
    a.ids.length === b.ids.length &&
    a.ids.every((id, i) => id === b.ids[i])
  );
}

/** `POST /api/library/exports` response. */
export interface LibraryExportJob {
  id: string;
  snapshotAt: string;
  expiresAt: string;
  includesTrash: boolean;
  counts: { active: number; trash: number; total: number };
  /** Total UTF-8 bytes of the bodies in the snapshot. */
  bodyBytes: number;
  /** Notes in the snapshot with local changes that Atlas hasn't acknowledged. */
  unsynced: number;
  /** Pass to the first `GET /api/library/exports/:id?cursor=`. */
  cursor: string;
  /** The same report as the preflight, for this snapshot. */
  tooLargeToImport: ImportSizeReport;
}

/** `GET /api/library/exports/:id?cursor=` response. */
export interface LibraryExportPage {
  notes: LibraryExportRecord[];
  /** Null after the final page. The server releases the job at that point. */
  nextCursor: string | null;
}

const NOTE_ID = /^[0-9a-f]{24}$/;

export function isNoteId(value: unknown): value is string {
  return typeof value === "string" && NOTE_ID.test(value);
}

/** Byte length of a string encoded as UTF-8, without TextEncoder. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      (value.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4;
      i++;
    } else bytes += 3; // BMP, or a lone surrogate encoded as U+FFFD
  }
  return bytes;
}

// Path separators and characters Windows, macOS or common archivers reject.
const RESERVED = /[/\\:*?"<>|]/g;
// C0 and C1 controls, including tab, CR and LF.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
// Bidirectional overrides can disguise a filename's real extension.
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// Windows treats these as devices when they form the name before the first dot.
const DEVICE_NAMES =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;
export const UNTITLED_STEM = "Untitled";

function graphemes(value: string): string[] {
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (!Segmenter) return Array.from(value);
  return Array.from(
    new Segmenter(undefined, { granularity: "grapheme" }).segment(value),
    (s) => s.segment,
  );
}

function trimDotsAndSpaces(value: string): string {
  return value.replace(/^[\s.]+|[\s.]+$/gu, "");
}

// Lone surrogates can't be encoded as UTF-8. Replace them as TextEncoder does,
// so the ZIP entry name and the manifest path stay identical.
function wellFormed(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      } else out += "\ufffd";
    } else if (code >= 0xdc00 && code <= 0xdfff) out += "\ufffd";
    else out += value[i];
  }
  return out;
}

function clean(value: string): string {
  // Normalize again after every removal: dropping a control character can
  // bring a base letter and a combining mark together.
  return trimDotsAndSpaces(
    wellFormed(value)
      .normalize("NFC")
      .replace(BIDI_CONTROLS, "")
      .replace(RESERVED, " ")
      .replace(CONTROLS, " ")
      .replace(/\s+/gu, " ")
      .normalize("NFC"),
  );
}

function isDeviceName(stem: string): boolean {
  return DEVICE_NAMES.test(stem.split(".")[0].trimEnd());
}

function truncate(value: string, maxBytes: number): string {
  let bytes = 0;
  let kept = "";
  for (const g of graphemes(value)) {
    bytes += utf8ByteLength(g);
    if (bytes > maxBytes) break;
    kept += g;
  }
  return kept;
}

function stemStep(input: string): string {
  let stem = clean(input);
  if (!stem) return UNTITLED_STEM;
  // Reserve the prefix byte before truncating so the result stays in bounds.
  const prefix = isDeviceName(stem) ? "_" : "";
  const limit = LIBRARY_ARCHIVE_LIMITS.maxStemBytes - prefix.length;
  if (utf8ByteLength(stem) > limit) stem = clean(truncate(stem, limit));
  if (!stem) return UNTITLED_STEM;
  return (isDeviceName(stem) ? "_" : "") + stem;
}

/**
 * A readable, portable filename stem for a note title. Preserves Unicode
 * (normalized to NFC), drops bidirectional controls, replaces separators,
 * reserved and control characters with spaces, collapses whitespace, strips
 * leading and trailing dots and spaces, prefixes Windows device names with
 * `_` and truncates on a grapheme boundary to `maxStemBytes` UTF-8 bytes.
 * Never returns an empty string. The result is a fixed point:
 * `noteFileStem(noteFileStem(t)) === noteFileStem(t)`.
 */
export function noteFileStem(title: string): string {
  let stem = stemStep(title);
  // Truncation or prefixing can expose a new edge case. Repeat until stable.
  for (let i = 0; i < 8; i++) {
    const next = stemStep(stem);
    if (next === stem) return stem;
    stem = next;
  }
  return UNTITLED_STEM;
}

/** Archive path for a note body: `notes/<stem>--<full id>.md`. */
export function notePath(title: string, id: string): string {
  if (!isNoteId(id)) throw new TypeError("Invalid note ID");
  return `${NOTES_DIRECTORY}${noteFileStem(title)}--${id}.md`;
}

/**
 * Comparison key for archive paths on case-insensitive, normalization-
 * insensitive file systems. Upper-then-lower casing approximates full Unicode
 * case folding, for example `ß` and `SS`.
 */
export function pathKey(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/** Epoch milliseconds that serialize as canonical ISO timestamps (0000–9999). */
export const MIN_ISO_TIME = -62_167_219_200_000;
export const MAX_ISO_TIME = 253_402_300_799_999;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A canonical `Date#toISOString()` value. */
export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

/** Why a path is unsafe or malformed for the given note ID, or null. */
export function notePathProblem(path: string, id: string): string | null {
  if (!path.startsWith(NOTES_DIRECTORY)) return "must be inside notes/";
  const name = path.slice(NOTES_DIRECTORY.length);
  if (name.includes("/") || name.includes("\\"))
    return "must not contain subdirectories or separators";
  if (path !== path.normalize("NFC")) return "must be NFC-normalized";
  if (!name.endsWith(`--${id}.md`)) return "must end with --<id>.md";
  const stem = name.slice(0, -`--${id}.md`.length);
  if (!stem || stem !== noteFileStem(stem))
    return "has an invalid filename stem";
  return null;
}

export interface ManifestIssue {
  /** Location such as `notes[3].path`. */
  at: string;
  message: string;
  /** The affected note's ID and title, when the manifest provides them. */
  noteId?: string;
  noteTitle?: string;
}

/** A one-line description of an issue that names the note, for people. */
export function describeManifestIssue(issue: ManifestIssue): string {
  const field = issue.at.replace(/^notes\[\d+\]\.?/, "") || "entry";
  if (issue.noteId === undefined && issue.noteTitle === undefined)
    return `${issue.at || "manifest"} ${issue.message}`;
  const name =
    issue.noteTitle !== undefined
      ? `“${issue.noteTitle || "Untitled"}”`
      : "A note";
  return `${name}${issue.noteId ? ` (${issue.noteId})` : ""}: ${field} ${issue.message}`;
}

export type ManifestValidation =
  | { ok: true; manifest: LibraryManifest }
  | { ok: false; issues: ManifestIssue[] };

const NOTE_KEYS = [
  "id",
  "path",
  "bytes",
  "sha256",
  "title",
  "tags",
  "notebookId",
  "createdAt",
  "updatedAt",
  "deletedAt",
] as const;
const MANIFEST_KEYS = [
  "format",
  "version",
  "exportedAt",
  "includesTrash",
  "notes",
] as const;
const MAX_ISSUES = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(value: Record<string, unknown>, known: readonly string[]) {
  return Object.keys(value).filter((key) => !known.includes(key));
}

/**
 * Validate a parsed `manifest.json`. Rejects unknown fields, unsupported
 * versions, malformed or duplicate IDs, unsafe or duplicate paths (after NFC
 * normalization and case folding), non-canonical timestamps and trash markers
 * that contradict `includesTrash`. Reports at most 50 issues.
 */
export function validateLibraryManifest(value: unknown): ManifestValidation {
  const issues: ManifestIssue[] = [];
  const fail = (at: string, message: string, note?: Record<string, unknown>) => {
    if (issues.length >= MAX_ISSUES) return;
    const issue: ManifestIssue = { at, message };
    if (note && typeof note.id === "string") issue.noteId = note.id;
    if (note && typeof note.title === "string") issue.noteTitle = note.title;
    issues.push(issue);
  };
  if (!isRecord(value)) {
    fail("", "must be a JSON object");
    return { ok: false, issues };
  }
  if (value.format !== LIBRARY_ARCHIVE_FORMAT)
    fail("format", `must be "${LIBRARY_ARCHIVE_FORMAT}"`);
  if (value.version !== LIBRARY_ARCHIVE_VERSION) {
    fail(
      "version",
      typeof value.version === "number" && value.version > LIBRARY_ARCHIVE_VERSION
        ? "is newer than this app supports"
        : `must be ${LIBRARY_ARCHIVE_VERSION}`,
    );
    return { ok: false, issues };
  }
  for (const key of unknownKeys(value, MANIFEST_KEYS))
    fail(key, "is not part of format v1");
  if (!isIsoTimestamp(value.exportedAt))
    fail("exportedAt", "must be an ISO 8601 UTC timestamp");
  if (typeof value.includesTrash !== "boolean")
    fail("includesTrash", "must be true or false");
  if (!Array.isArray(value.notes)) {
    fail("notes", "must be an array");
    return { ok: false, issues };
  }
  if (value.notes.length > LIBRARY_ARCHIVE_LIMITS.maxNotes) {
    // Stop before inspecting an unbounded list.
    fail("notes", `must list at most ${LIBRARY_ARCHIVE_LIMITS.maxNotes} notes`);
    return { ok: false, issues };
  }
  let totalBytes = 0;

  const ids = new Set<string>();
  const paths = new Set<string>();
  value.notes.forEach((note: unknown, index) => {
    const at = `notes[${index}]`;
    if (!isRecord(note)) return fail(at, "must be an object");
    const issue = (where: string, message: string) => fail(where, message, note);
    for (const key of unknownKeys(note, NOTE_KEYS))
      issue(`${at}.${key}`, "is not part of format v1");
    if (!isNoteId(note.id)) issue(`${at}.id`, "must be 24 lowercase hex digits");
    else if (ids.has(note.id)) issue(`${at}.id`, "is a duplicate");
    else ids.add(note.id);
    if (typeof note.path !== "string") issue(`${at}.path`, "must be a string");
    else {
      const problem = isNoteId(note.id)
        ? notePathProblem(note.path, note.id)
        : null;
      if (problem) issue(`${at}.path`, problem);
      const key = pathKey(note.path);
      if (paths.has(key)) issue(`${at}.path`, "collides with another path");
      paths.add(key);
    }
    if (
      typeof note.bytes !== "number" ||
      !Number.isSafeInteger(note.bytes) ||
      note.bytes < 0
    )
      issue(`${at}.bytes`, "must be a non-negative integer");
    else if (note.bytes > LIBRARY_ARCHIVE_LIMITS.maxBodyBytes)
      issue(
        `${at}.bytes`,
        `must be at most ${LIBRARY_ARCHIVE_LIMITS.maxBodyBytes} bytes`,
      );
    else totalBytes += note.bytes;
    if (typeof note.sha256 !== "string" || !SHA256_HEX.test(note.sha256))
      issue(`${at}.sha256`, "must be 64 lowercase hex digits");
    if (typeof note.title !== "string") issue(`${at}.title`, "must be a string");
    if (
      !Array.isArray(note.tags) ||
      !note.tags.every((tag) => typeof tag === "string")
    )
      issue(`${at}.tags`, "must be an array of strings");
    if (typeof note.notebookId !== "string" || !note.notebookId)
      issue(`${at}.notebookId`, "must be a non-empty string");
    for (const key of ["createdAt", "updatedAt"] as const)
      if (!isIsoTimestamp(note[key]))
        issue(`${at}.${key}`, "must be an ISO 8601 UTC timestamp");
    if (note.deletedAt !== null && !isIsoTimestamp(note.deletedAt))
      issue(`${at}.deletedAt`, "must be null or an ISO 8601 UTC timestamp");
    else if (note.deletedAt !== null && value.includesTrash === false)
      issue(`${at}.deletedAt`, "must be null when includesTrash is false");
  });
  if (totalBytes > LIBRARY_ARCHIVE_LIMITS.maxBodyBytes)
    fail(
      "notes",
      `must total at most ${LIBRARY_ARCHIVE_LIMITS.maxBodyBytes} bytes of Markdown`,
    );

  return issues.length
    ? { ok: false, issues }
    : { ok: true, manifest: value as unknown as LibraryManifest };
}

/**
 * The manifest entry for an exported record, given its encoded body and that
 * body's digest from `bodyDigest`.
 */
export function manifestEntry(
  record: LibraryExportRecord,
  digest: { bytes: number; sha256: string },
): LibraryManifestNote {
  return {
    id: record.id,
    path: notePath(record.title, record.id),
    bytes: digest.bytes,
    sha256: digest.sha256,
    title: record.title,
    tags: record.tags,
    notebookId: record.notebookId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  };
}

/** Stable, human-readable `manifest.json` text with a final newline. */
export function serializeManifest(manifest: LibraryManifest): string {
  return JSON.stringify(manifest, null, 2) + "\n";
}

// --- Body digests -----------------------------------------------------------

interface SubtleDigest {
  digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
}

function webCryptoSubtle(): SubtleDigest | undefined {
  return (globalThis as { crypto?: { subtle?: SubtleDigest } }).crypto?.subtle;
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * SHA-256 in plain JavaScript, for runtimes without WebCrypto, such as a
 * webview origin that isn't a secure context. Exported for tests.
 */
export function sha256HexFallback(data: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  // Hash whole blocks straight from the input, then a padded copy of the
  // remainder, so the input is never copied whole.
  const tailStart = data.length - (data.length % 64);
  const tailLength = data.length - tailStart + 9 <= 64 ? 64 : 128;
  const tail = new Uint8Array(tailLength);
  tail.set(data.subarray(tailStart));
  tail[data.length - tailStart] = 0x80;
  const view = new DataView(tail.buffer);
  view.setUint32(tailLength - 8, Math.floor(data.length / 2 ** 29));
  view.setUint32(tailLength - 4, (data.length * 8) >>> 0);
  const blocks = (tailStart + tailLength) / 64;
  for (let block = 0; block < blocks; block++) {
    const offset = block * 64;
    const source = offset < tailStart ? data : tail;
    const base = offset < tailStart ? offset : offset - tailStart;
    for (let i = 0; i < 16; i++) {
      const j = base + i * 4;
      w[i] =
        ((source[j] << 24) | (source[j + 1] << 16) | (source[j + 2] << 8) | source[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15];
      const b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

/** Lowercase hex SHA-256, using WebCrypto when the runtime offers it. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const subtle = webCryptoSubtle();
  if (!subtle) return sha256HexFallback(data);
  const digest = new Uint8Array(await subtle.digest("SHA-256", data));
  return Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The manifest's `bytes` and `sha256` for an encoded body. */
export async function bodyDigest(
  body: Uint8Array,
): Promise<{ bytes: number; sha256: string }> {
  return { bytes: body.length, sha256: await sha256Hex(body) };
}

/**
 * Check an archive body against its manifest entry. Returns null when the
 * length and SHA-256 match, otherwise an issue that names the note. Never
 * throws: a missing body, a body that isn't bytes, or an entry whose `bytes`
 * or `sha256` is malformed is reported as an issue. Run
 * `validateLibraryManifest` first for the full contract.
 */
export async function verifyNoteBody(
  entry: LibraryManifestNote,
  body: unknown,
): Promise<ManifestIssue | null> {
  const fields = entry as unknown as Record<string, unknown>;
  const at = typeof fields.path === "string" ? fields.path : "";
  const issue = (where: string, message: string): ManifestIssue => {
    const result: ManifestIssue = { at: where, message };
    if (typeof fields.id === "string") result.noteId = fields.id;
    if (typeof fields.title === "string") result.noteTitle = fields.title;
    return result;
  };
  const bytes = fields.bytes;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)
    return issue(`${at}#bytes`, "must be a non-negative integer");
  if (typeof fields.sha256 !== "string" || !SHA256_HEX.test(fields.sha256))
    return issue(`${at}#sha256`, "must be 64 lowercase hex digits");
  if (body === undefined || body === null)
    return issue(at, "is missing from the archive");
  // Buffer and Uint8Array from other realms report the same tag.
  if (Object.prototype.toString.call(body) !== "[object Uint8Array]")
    return issue(at, "must be read as bytes");
  const data = body as Uint8Array;
  if (data.length !== bytes)
    return issue(
      at,
      `has ${data.length} bytes, but the manifest lists ${bytes}`,
    );
  if ((await sha256Hex(data)) !== fields.sha256)
    return issue(at, "doesn’t match the manifest’s SHA-256");
  return null;
}
