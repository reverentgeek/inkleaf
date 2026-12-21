/**
 * Inkleaf library archive, format v1.
 *
 * One ZIP holds `manifest.json` and one UTF-8 Markdown body per note under
 * `notes/`. The manifest stores all metadata once. Bodies are the exact bytes
 * SQLite holds, with no frontmatter and no whitespace normalization. Manifest
 * IDs are authoritative. The filename only locates the body and helps people
 * browsing the unzipped folder.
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
  if (value.notes.length > LIBRARY_ARCHIVE_LIMITS.maxNotes)
    fail("notes", `must list at most ${LIBRARY_ARCHIVE_LIMITS.maxNotes} notes`);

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

  return issues.length
    ? { ok: false, issues }
    : { ok: true, manifest: value as unknown as LibraryManifest };
}

/** The manifest entry for an exported record. */
export function manifestEntry(record: LibraryExportRecord): LibraryManifestNote {
  return {
    id: record.id,
    path: notePath(record.title, record.id),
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
