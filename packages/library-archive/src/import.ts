/**
 * Library import protocol, shared by the webview and Express.
 *
 * A restore uploads each selected note once. Notes whose one-note JSON batch
 * fits the Express limit (`fitsImportRequest`) travel in `LibraryImportBatch`
 * requests. Larger bodies travel as `IMPORT_CHUNK_BYTES` binary chunks, with
 * their metadata sent separately as JSON. Nothing reaches the library until
 * `POST /api/library/imports/:id/commit` verifies every body against its
 * manifest entry and inserts all notes in one SQLite transaction.
 */
// index.ts re-exports this module, so only read its bindings inside
// functions: they aren't initialized while this module first evaluates.
import {
  sha256Hex,
  type LibraryImportNote,
  type LibraryManifestNote,
} from "./index.js";

/**
 * Largest note body Inkleaf saves or imports, in UTF-8 bytes. Atlas stores a
 * note, and each history snapshot, as one document of at most 16 MiB, and
 * revision sync writes a note with up to two snapshots in one transaction.
 * 8 MiB leaves room for title, tags and the embedding.
 */
export const MAX_NOTE_BYTES = 8 * 1024 * 1024;

/** Bytes per binary chunk of a large note in an import. */
export const IMPORT_CHUNK_BYTES = 1024 * 1024;

/**
 * Largest JSON body Express parses (`express.json({ limit: "5mb" })`), equal
 * to `IMPORT_REQUEST_LIMIT_BYTES`.
 */
export const JSON_REQUEST_LIMIT_BYTES = 5 * 1024 * 1024;

/**
 * Content type of a note save or create whose JSON would exceed the Express
 * limit: one line of JSON metadata, a line feed, then the exact UTF-8 body.
 */
export const NOTE_REQUEST_CONTENT_TYPE = "application/vnd.inkleaf.note";

/** Largest metadata line in a note request or import header, in bytes. */
export const MAX_NOTE_METADATA_BYTES = 1024 * 1024;

/** Notes per `POST /api/library/imports/preview` request. */
export const IMPORT_PREVIEW_MAX_NOTES = 500;

/** Notes per JSON batch, in addition to the byte limit. */
export const IMPORT_BATCH_MAX_NOTES = 200;

/** Distinct link targets a preview may list for one note. */
export const IMPORT_MAX_TARGETS = 10_000;

/** Import job IDs are client-generated: 32 lowercase hex digits. */
export const IMPORT_ID = /^[0-9a-f]{32}$/;

// --- UTF-8 without DOM typings ----------------------------------------------

interface TextCodecs {
  TextEncoder?: new () => { encode(value: string): Uint8Array };
  TextDecoder?: new (
    label: string,
    options: { fatal: boolean; ignoreBOM: boolean },
  ) => { decode(value: Uint8Array): string };
}

/** UTF-8 bytes of a string. Lone surrogates become U+FFFD, as TextEncoder does. */
export function utf8Encode(value: string): Uint8Array {
  const Encoder = (globalThis as TextCodecs).TextEncoder;
  if (Encoder) return new Encoder().encode(value);
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    let code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else code = 0xfffd;
    } else if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000)
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 63),
        0x80 | ((code >> 6) & 63),
        0x80 | (code & 63),
      );
  }
  return Uint8Array.from(out);
}

/**
 * Decode exact UTF-8, or return null for malformed input. A byte order mark
 * stays in the text, so encoding the result gives back the same bytes.
 */
export function utf8DecodeExact(bytes: Uint8Array): string | null {
  const Decoder = (globalThis as TextCodecs).TextDecoder;
  if (!Decoder) throw new Error("TextDecoder is required");
  try {
    return new Decoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

// --- Chunks -------------------------------------------------------------------

/** Number of `IMPORT_CHUNK_BYTES` chunks for a body of `bytes`. */
export function importChunkCount(bytes: number): number {
  return Math.ceil(bytes / IMPORT_CHUNK_BYTES);
}

/** Exact length of chunk `index`, or -1 when the index is out of range. */
export function importChunkLength(bytes: number, index: number): number {
  const count = importChunkCount(bytes);
  if (!Number.isSafeInteger(index) || index < 0 || index >= count) return -1;
  return index < count - 1 ? IMPORT_CHUNK_BYTES : bytes - IMPORT_CHUNK_BYTES * (count - 1);
}

// --- Fingerprints ---------------------------------------------------------------

/** The fields that identify an archived note's content and placement. */
export type FingerprintFields = Pick<
  LibraryManifestNote,
  "id" | "sha256" | "title" | "tags" | "notebookId" | "createdAt" | "deletedAt"
>;

/**
 * Identifies one archived version of a note: its source ID, body digest,
 * title, tags, notebook, creation time and whether it's in Trash. The
 * modification and trash times aren't included, so moving a note to Trash
 * and back, which changes only those, still yields the same content.
 * Receipts store it to recognize an exact repeat.
 */
export async function importFingerprint(note: FingerprintFields): Promise<string> {
  const canonical = JSON.stringify([
    "inkleaf-import/1",
    note.id,
    note.sha256,
    note.title,
    note.tags,
    note.notebookId,
    note.createdAt,
    note.deletedAt !== null,
  ]);
  return sha256Hex(utf8Encode(canonical));
}

/** UTF-8 bytes of a note's title, tags and notebook as JSON. */
export function noteMetadataBytes(
  note: Pick<LibraryManifestNote, "title" | "tags" | "notebookId">,
): number {
  return utf8Encode(
    JSON.stringify({ title: note.title, tags: note.tags, notebookId: note.notebookId }),
  ).length;
}

// --- Note requests over the JSON limit ------------------------------------------

/** Metadata line of a `NOTE_REQUEST_CONTENT_TYPE` request. */
export interface NoteRequestMetadata {
  title?: string;
  tags?: string[];
  notebookId?: string;
  expectedUpdatedAt?: string;
  /** UTF-8 length of the body that follows. */
  bytes: number;
}

/** Frame a note save or create as metadata JSON, a line feed and the body. */
export function encodeNoteRequest(
  metadata: Omit<NoteRequestMetadata, "bytes">,
  body: Uint8Array,
): Uint8Array {
  const head = utf8Encode(JSON.stringify({ ...metadata, bytes: body.length }) + "\n");
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

export type DecodedNoteRequest =
  | { ok: true; metadata: Record<string, unknown>; markdown: string }
  | { ok: false; error: string };

/**
 * Split a framed note request. Checks the metadata size, that `bytes` matches
 * the body and that the body is well-formed UTF-8. Field validation is the
 * route's job.
 */
export function decodeNoteRequest(raw: Uint8Array): DecodedNoteRequest {
  const newline = raw.indexOf(0x0a);
  if (newline < 0 || newline > MAX_NOTE_METADATA_BYTES)
    return { ok: false, error: "missing or oversized metadata" };
  const head = utf8DecodeExact(raw.subarray(0, newline));
  let metadata: unknown;
  try {
    metadata = head === null ? null : JSON.parse(head);
  } catch {
    metadata = null;
  }
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))
    return { ok: false, error: "metadata must be a JSON object" };
  const body = raw.subarray(newline + 1);
  if ((metadata as { bytes?: unknown }).bytes !== body.length)
    return { ok: false, error: "body length doesn’t match" };
  if (body.length > MAX_NOTE_BYTES) return { ok: false, error: "note too large" };
  const markdown = utf8DecodeExact(body);
  if (markdown === null) return { ok: false, error: "body isn’t valid UTF-8" };
  const { bytes: _bytes, ...rest } = metadata as Record<string, unknown>;
  return { ok: true, metadata: rest, markdown };
}

// --- Preview ---------------------------------------------------------------------

/** One archived note in `POST /api/library/imports/preview`. No body. */
export interface LibraryImportPreviewNote {
  id: string;
  bytes: number;
  sha256: string;
  title: string;
  tags: string[];
  notebookId: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  /** Distinct IDs of notes this body links to, parsed by the webview. */
  targets: string[];
}

export interface LibraryImportPreviewRequest {
  notes: LibraryImportPreviewNote[];
}

/**
 * - `new`: no local copy is known. Importing allocates a fresh ID.
 * - `exact`: a local note has this content, trash state and metadata, either
 *   under the same ID (from sync or the original library) or as a copy an
 *   earlier import wrote, unchanged since. The copy counts even if the note
 *   with the same ID differs. It can be reused.
 * - `divergent`: only notes with the same source but different content are
 *   here. The user must choose to import a copy or skip it.
 */
export type ImportMatchStatus = "new" | "exact" | "divergent";

export interface LibraryImportPreviewResult {
  id: string;
  fingerprint: string;
  status: ImportMatchStatus;
  /** How the local copy was found. Null for `new`. */
  match: "same-id" | "receipt" | null;
  local: { id: string; title: string; updatedAt: string; trashed: boolean } | null;
  /**
   * For an `exact` match from a receipt: where the import that wrote the
   * local note pointed each of its targets. Later imports that reused it
   * didn't change its links, so their maps don't count. The webview flags the
   * note when this import maps a target elsewhere.
   */
  previousTargets: Record<string, string> | null;
  /**
   * For an `exact` match: targets whose link in the local note leads to no
   * note here, such as an unfilled placeholder or a purged note. A target in
   * Trash is still here.
   */
  missingTargets: string[];
  /**
   * For a `new` note: the placeholder ID an earlier import gave links to
   * it. Importing the note uses that ID, so those links resolve. Null once
   * any note has had that ID, even if it was deleted since.
   */
  placeholder: string | null;
  /** Other local notes with the same normalized title. A warning only. */
  sameTitle: number;
}

export interface LibraryImportPreviewResponse {
  notes: LibraryImportPreviewResult[];
  /**
   * Placeholder IDs a commit would reuse for targets without a destination,
   * so every reference to one missing note shares one ID across imports.
   * Other unresolved targets get a fresh placeholder.
   */
  placeholders: Record<string, string>;
  /** Changes when any import commits. A commit with an older value is stale. */
  receiptSeq: number;
}

// --- Jobs ------------------------------------------------------------------------

/** What the commit does with one archived note. Omitted notes are skipped. */
export interface LibraryImportJobEntry {
  id: string;
  /** `import` inserts a copy with a fresh ID. `reuse` maps links to `observed.localId`. */
  action: "import" | "reuse";
  fingerprint: string;
  /** Body length, to bound staging and count chunks. */
  bytes: number;
  /** For `import`: JSON batch when `fitsImportRequest`, otherwise chunks. */
  upload: "batch" | "chunks" | null;
  /** The preview this choice was made on. A different state at commit is stale. */
  observed: {
    status: ImportMatchStatus;
    localId: string | null;
    localUpdatedAt: string | null;
    /** The placeholder the preview said this note would take. Null unless `status` is `new`. */
    placeholder: string | null;
  };
}

/** `POST /api/library/imports` */
export interface LibraryImportJobRequest {
  /** Client-generated operation ID. Retrying creation with it is safe. */
  id: string;
  exportedAt: string;
  receiptSeq: number;
  entries: LibraryImportJobEntry[];
}

/** Metadata for a note whose body arrives in chunks. */
export type LibraryImportNoteHeader = Omit<LibraryImportNote, "markdown">;

export type LibraryImportState = "uploading" | "committing" | "committed";

/** `GET /api/library/imports/:id` while the job is open. */
export interface LibraryImportStatus {
  id: string;
  state: LibraryImportState;
  expiresAt: string | null;
  /** What the commit still needs. Empty once everything arrived. */
  missing: {
    notes: string[];
    chunks: Array<{ id: string; indexes: number[] }>;
  };
  receipt: LibraryImportReceipt | null;
}

export type ImportMapKind = "imported" | "reused" | "placeholder";

/** Returned by the commit, and again for a retry after a lost reply. */
export interface LibraryImportReceipt {
  id: string;
  state: "committed";
  committedAt: string;
  exportedAt: string;
  counts: {
    imported: number;
    active: number;
    trash: number;
    reused: number;
    placeholders: number;
  };
  /** Source ID to local ID for every imported, reused and placeholder target. */
  idMap: Record<string, { localId: string; kind: ImportMapKind }>;
  /** True when this response replays a commit that already happened. */
  replayed: boolean;
}

/** Bytes a JSON request with these notes needs, wrapper included. */
export function batchRequestBytes(notes: LibraryImportNote[]): number {
  return utf8Encode(JSON.stringify({ notes })).length;
}
