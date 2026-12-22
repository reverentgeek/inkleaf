// Library import in the webview: read and verify the archive, ask Express
// for a preview, then upload the confirmed notes and commit them at once.
// The webview never logs note bodies, titles or archive paths.
import {
  IMPORT_BATCH_MAX_NOTES,
  IMPORT_CHUNK_BYTES,
  IMPORT_MAX_TARGETS,
  IMPORT_REQUEST_LIMIT_BYTES,
  MAX_NOTE_BYTES,
  MAX_NOTE_METADATA_BYTES,
  describeManifestIssue,
  importChunkCount,
  importRequestBytes,
  noteMetadataBytes,
  type LibraryExportRecord,
  type LibraryImportJobEntry,
  type LibraryImportNote,
  type LibraryImportPreviewNote,
  type LibraryImportPreviewResult,
  type LibraryImportReceipt,
  type LibraryImportStatus,
} from "@inkleaf/library-archive";
import {
  ArchiveFormatError,
  ArchiveReadCancelled,
  readLibraryArchive,
} from "@inkleaf/library-archive/reader";
import { exceedsParseBound, mayContainBoundNoteLinks } from "@inkleaf/note-links";
import { api } from "../api/client";
import { scanImportTargets } from "./workerClient";

export type LibraryImportErrorKind =
  | "cancelled"
  | "format"
  | "stale"
  | "expired"
  | "busy"
  | "corrupt"
  | "server"
  | "network";

export class LibraryImportError extends Error {
  constructor(
    readonly kind: LibraryImportErrorKind,
    message: string,
    /** Specific problems, such as archive issues or changed note IDs. */
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "LibraryImportError";
  }
}

const cancelled = () => new LibraryImportError("cancelled", "Import cancelled. Nothing was imported.");

/** One archived note that passed every check. */
export interface ImportCandidate extends Omit<LibraryImportNote, "markdown"> {
  /** Bound note-link targets in the body. */
  targets: string[];
  /** Verified UTF-8 body. */
  body: Uint8Array;
}

/** A note the import leaves out, with a reason safe to show. */
export interface RejectedNote {
  id: string;
  title: string;
  reason: string;
}

export interface ArchiveAnalysis {
  fileName: string;
  exportedAt: string;
  candidates: ImportCandidate[];
  rejected: RejectedNote[];
}

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const decoder = new TextDecoder();

/**
 * Read and verify an archive, then check each note against the import
 * limits. Links are parsed only in bodies that contain an internal link
 * prefix, in a worker with a time limit. Notes that fail a check are
 * rejected individually; a damaged archive is rejected as a whole.
 */
export async function analyzeArchive(
  fileName: string,
  zip: Uint8Array,
  options: { signal: AbortSignal; onProgress?: (done: number, total: number) => void },
): Promise<ArchiveAnalysis> {
  const { signal } = options;
  let contents;
  try {
    contents = await readLibraryArchive(zip, {
      signal,
      pause,
      onProgress: options.onProgress,
    });
  } catch (error) {
    if (error instanceof ArchiveReadCancelled || signal.aborted) throw cancelled();
    if (error instanceof ArchiveFormatError)
      throw new LibraryImportError(
        "format",
        "This file isn’t an Inkleaf library archive Inkleaf can import. Nothing was imported.",
        error.issues.map(describeManifestIssue),
      );
    throw error;
  }
  const candidates: ImportCandidate[] = [];
  const rejected: RejectedNote[] = [];
  for (const note of contents.manifest.notes) {
    if (signal.aborted) throw cancelled();
    const body = contents.bodies.get(note.id)!;
    const { path: _path, ...fields } = note;
    const reject = (reason: string) => rejected.push({ id: note.id, title: note.title, reason });
    if (note.bytes > MAX_NOTE_BYTES) {
      reject(`is larger than the ${MAX_NOTE_BYTES / 1024 / 1024} MB note limit`);
      continue;
    }
    if (noteMetadataBytes(fields) > MAX_NOTE_METADATA_BYTES) {
      reject("has a title or tags too long to import");
      continue;
    }
    let targets: string[] = [];
    const text = decoder.decode(body);
    if (mayContainBoundNoteLinks(text)) {
      if (exceedsParseBound(text)) {
        reject("has links but a paragraph too long to check them");
        continue;
      }
      try {
        targets = await scanImportTargets(text);
      } catch {
        if (signal.aborted) throw cancelled();
        reject("has links that couldn’t be checked in time");
        continue;
      }
      if (targets.length > IMPORT_MAX_TARGETS) {
        reject("links to too many notes");
        continue;
      }
    }
    candidates.push({ ...fields, targets, body });
  }
  return {
    fileName,
    exportedAt: contents.manifest.exportedAt,
    candidates,
    rejected,
  };
}

// --- Preview -----------------------------------------------------------------------

export interface ImportPreview {
  receiptSeq: number;
  results: Map<string, LibraryImportPreviewResult>;
  /** Placeholders that earlier imports recorded for missing targets. */
  placeholders: Record<string, string>;
}

// Leave room for keys, punctuation and the server's limit.
const PREVIEW_REQUEST_BYTES = 4 * 1024 * 1024;
const PREVIEW_BATCH_NOTES = 500;

function previewBatches(candidates: ImportCandidate[]): LibraryImportPreviewNote[][] {
  const batches: LibraryImportPreviewNote[][] = [];
  let batch: LibraryImportPreviewNote[] = [];
  let bytes = 0;
  for (const c of candidates) {
    const { body: _body, ...note } = c;
    const size = noteMetadataBytes(note) + 400 + note.targets.length * 27;
    if (batch.length && (bytes + size > PREVIEW_REQUEST_BYTES || batch.length >= PREVIEW_BATCH_NOTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(note);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/**
 * Compare every candidate with this library. Preview writes nothing. Batches
 * must agree on the import receipt they saw; if another import commits in
 * between, the preview starts over.
 */
export async function previewArchive(
  analysis: ArchiveAnalysis,
  signal: AbortSignal,
): Promise<ImportPreview> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const results = new Map<string, LibraryImportPreviewResult>();
    const placeholders: Record<string, string> = {};
    let receiptSeq: number | null = null;
    let consistent = true;
    for (const batch of previewBatches(analysis.candidates)) {
      if (signal.aborted) throw cancelled();
      const response = await withRetry(() => api.library.previewImport(batch, signal), signal);
      if (receiptSeq !== null && response.receiptSeq !== receiptSeq) {
        consistent = false;
        break;
      }
      receiptSeq = response.receiptSeq;
      for (const result of response.notes) results.set(result.id, result);
      Object.assign(placeholders, response.placeholders);
    }
    if (consistent) return { receiptSeq: receiptSeq ?? 0, results, placeholders };
  }
  throw new LibraryImportError(
    "busy",
    "Another import kept changing the library. Try again when it finishes.",
  );
}

// --- Choices -----------------------------------------------------------------------

export type ImportChoice = "import" | "reuse" | "skip";

export interface ImportPlan {
  /** Entries for the job, in archive order. */
  entries: Array<{ candidate: ImportCandidate; action: "import" | "reuse"; result: LibraryImportPreviewResult }>;
  counts: {
    active: number;
    trash: number;
    reused: number;
    copies: number;
    skipped: number;
  };
  /** Divergent notes still without a choice. */
  undecided: string[];
  /** Imported notes whose links will point to placeholders. */
  unresolved: Array<{ id: string; title: string; missing: number }>;
  /** Reused notes whose existing links map a target differently from this import. */
  reuseWarnings: Array<{ id: string; title: string }>;
}

/** The default choice for a note: new notes import, exact repeats reuse. */
export function defaultChoice(result: LibraryImportPreviewResult): ImportChoice | null {
  if (result.status === "new") return "import";
  if (result.status === "exact") return "reuse";
  return null;
}

/**
 * The job the current choices describe. Excluded Trash counts as skipped.
 * Divergent notes need an explicit choice. Reuse is offered only for exact
 * matches; its outgoing links are checked against the targets' choices.
 */
export function buildPlan(
  analysis: ArchiveAnalysis,
  preview: ImportPreview,
  choices: Map<string, ImportChoice>,
  includeTrash: boolean,
): ImportPlan {
  const action = new Map<string, ImportChoice>();
  const undecided: string[] = [];
  for (const c of analysis.candidates) {
    const result = preview.results.get(c.id)!;
    let choice = choices.get(c.id) ?? defaultChoice(result);
    if (c.deletedAt !== null && !includeTrash) choice = "skip";
    if (choice === "reuse" && result.status !== "exact") choice = null;
    if (choice === null) undecided.push(c.id);
    else action.set(c.id, choice);
  }
  const plan: ImportPlan = {
    entries: [],
    counts: { active: 0, trash: 0, reused: 0, copies: 0, skipped: 0 },
    undecided,
    unresolved: [],
    reuseWarnings: [],
  };
  // The local ID this plan gives a link target, or null for a fresh ID,
  // which never matches an earlier mapping.
  const plannedTarget = (t: string): string | null => {
    const target = preview.results.get(t);
    switch (action.get(t)) {
      case "reuse":
        return target!.local!.id;
      case "import":
        return target!.placeholder;
      default:
        return preview.placeholders[t] ?? null;
    }
  };
  for (const c of analysis.candidates) {
    const choice = action.get(c.id);
    const result = preview.results.get(c.id)!;
    if (!choice || choice === "skip") {
      if (choice === "skip") plan.counts.skipped++;
      continue;
    }
    plan.entries.push({ candidate: c, action: choice, result });
    if (choice === "reuse") {
      plan.counts.reused++;
      // Reuse doesn't rewrite the local note. Its links keep the mapping
      // they had: the IDs an earlier import assigned, or the archive's own
      // IDs for a same-ID note. Flag it when this import maps any target
      // elsewhere.
      const previous = (t: string) =>
        result.match === "same-id" ? t : result.previousTargets?.[t];
      if (c.targets.some((t) => {
        const now = plannedTarget(t);
        return now === null || now !== previous(t);
      }))
        plan.reuseWarnings.push({ id: c.id, title: c.title });
      continue;
    }
    if (c.deletedAt === null) plan.counts.active++;
    else plan.counts.trash++;
    if (result.status !== "new") plan.counts.copies++;
    const missing = c.targets.filter((t) => {
      const target = action.get(t);
      return target !== "import" && target !== "reuse";
    }).length;
    if (missing) plan.unresolved.push({ id: c.id, title: c.title, missing });
  }
  return plan;
}

// --- Upload and commit ----------------------------------------------------------------

const RETRIES = 4;

function isTransient(error: unknown) {
  if (error instanceof TypeError) return true;
  const status = (error as { status?: number }).status;
  return status === 502 || status === 503 || status === 504;
}

/**
 * Retry a request on network failures. Every import request is idempotent.
 * With `raw`, the last error is rethrown as the server sent it.
 */
async function withRetry<T>(run: () => Promise<T>, signal: AbortSignal, raw = false): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (signal.aborted) throw cancelled();
      if (!isTransient(error) || attempt >= RETRIES) throw raw ? error : fromServer(error);
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
}

type ServerError = Error & { status?: number; code?: string; body?: Record<string, unknown> };

function fromServer(error: unknown): Error {
  if (error instanceof LibraryImportError) return error;
  const e = error as ServerError;
  if (error instanceof TypeError)
    return new LibraryImportError(
      "network",
      "Inkleaf lost contact with the local server. Nothing was imported. Check that it’s running and try again.",
    );
  switch (e.code) {
    case "IMPORT_NOT_FOUND":
      return new LibraryImportError(
        "expired",
        "This import expired or the local server restarted. Nothing was imported. Start the import again.",
      );
    case "IMPORT_BUSY":
      return new LibraryImportError("busy", e.message);
    case "IMPORT_CORRUPT":
    case "IMPORT_NOTE_UNREADABLE":
      return new LibraryImportError("corrupt", e.message);
  }
  return new LibraryImportError(
    "server",
    e?.message ? `${e.message}` : "The import failed. Nothing was imported.",
  );
}

function randomId() {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function asRecord(c: ImportCandidate, markdown: string): LibraryExportRecord {
  return {
    id: c.id,
    title: c.title,
    markdown,
    tags: c.tags,
    notebookId: c.notebookId,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    deletedAt: c.deletedAt,
  };
}

export interface ImportProgress {
  stage: "uploading" | "committing";
  sentBytes: number;
  totalBytes: number;
}

export interface ImportRunOptions {
  signal: AbortSignal;
  onProgress?: (progress: ImportProgress) => void;
  /** Called once the commit request is sent; cancelling is no longer offered. */
  onCommitting?: () => void;
}

interface UploadUnit {
  candidate: ImportCandidate;
  chunks: boolean;
}

/**
 * Upload the planned notes and commit them in one transaction. Small notes
 * travel in JSON batches; a note whose one-note batch would exceed the 5 MB
 * JSON limit travels as metadata plus 1 MiB binary chunks. Every request is
 * retried on network failures. Cancelling before the commit deletes the job.
 * A lost commit reply is recovered from the receipt.
 */
export async function runImport(
  analysis: ArchiveAnalysis,
  preview: ImportPreview,
  plan: ImportPlan,
  options: ImportRunOptions,
): Promise<LibraryImportReceipt> {
  const { signal } = options;
  const id = randomId();
  const units = new Map<string, UploadUnit>();
  const entries: LibraryImportJobEntry[] = plan.entries.map(({ candidate, action, result }) => {
    let upload: LibraryImportJobEntry["upload"] = null;
    if (action === "import") {
      const chunks =
        candidate.bytes > 0 &&
        importRequestBytes(asRecord(candidate, decoder.decode(candidate.body))) > IMPORT_REQUEST_LIMIT_BYTES;
      units.set(candidate.id, { candidate, chunks });
      upload = chunks ? "chunks" : "batch";
    }
    return {
      id: candidate.id,
      action,
      fingerprint: result.fingerprint,
      bytes: candidate.bytes,
      upload,
      observed: {
        status: result.status,
        localId: result.local?.id ?? null,
        localUpdatedAt: result.local?.updatedAt ?? null,
      },
    };
  });
  if (!entries.length) throw new LibraryImportError("server", "Choose at least one note to import.");

  let committing = false;
  const releaseOnExit = () => {
    if (!committing) api.library.cancelImportOnExit(id);
  };
  window.addEventListener("pagehide", releaseOnExit);
  try {
    await withRetry(
      () =>
        api.library.createImport(
          { id, exportedAt: analysis.exportedAt, receiptSeq: preview.receiptSeq, entries },
          signal,
        ),
      signal,
    );
    const totalBytes = [...units.values()].reduce((sum, u) => sum + u.candidate.bytes, 0);
    let sentBytes = 0;
    const progress = (bytes: number) => {
      sentBytes += bytes;
      options.onProgress?.({ stage: "uploading", sentBytes, totalBytes });
    };
    options.onProgress?.({ stage: "uploading", sentBytes, totalBytes });
    await uploadAll(id, [...units.values()], signal, progress);

    if (signal.aborted) throw cancelled();
    committing = true;
    options.onCommitting?.();
    options.onProgress?.({ stage: "committing", sentBytes: totalBytes, totalBytes });
    return await commitWithRecovery(id, units, signal);
  } catch (error) {
    // Release staged uploads. Cancelling never touches committed notes: a
    // committed job has a receipt and is no longer open.
    void api.library.cancelImport(id).catch(() => {});
    throw error instanceof LibraryImportError ? error : fromServer(error);
  } finally {
    window.removeEventListener("pagehide", releaseOnExit);
  }
}

async function uploadAll(
  id: string,
  units: UploadUnit[],
  signal: AbortSignal,
  progress: (bytes: number) => void,
  only?: LibraryImportStatus["missing"],
  round = 0,
) {
  const missingNotes = only && new Set(only.notes);
  const missingChunks = only && new Map(only.chunks.map((c) => [c.id, new Set(c.indexes)]));
  // Each round uses its own batch numbers, so a resent note never conflicts
  // with a batch the server already holds.
  let number = round * 100_000;
  let batch: LibraryImportNote[] = [];
  let batchBytes = 0;
  const sendBatch = async () => {
    if (!batch.length) return;
    const notes = batch;
    const n = number++;
    batch = [];
    batchBytes = 0;
    await withRetry(() => api.library.uploadBatch(id, n, notes, signal), signal);
    progress(notes.reduce((sum, note) => sum + note.bytes, 0));
  };
  for (const unit of units) {
    if (signal.aborted) throw cancelled();
    const c = unit.candidate;
    const { body, targets: _targets, ...header } = c;
    if (!unit.chunks) {
      if (missingNotes && !missingNotes.has(c.id)) continue;
      const note: LibraryImportNote = { ...header, markdown: decoder.decode(body) };
      const size = importRequestBytes(note);
      if (batch.length && (batchBytes + size > IMPORT_REQUEST_LIMIT_BYTES || batch.length >= IMPORT_BATCH_MAX_NOTES))
        await sendBatch();
      batch.push(note);
      batchBytes += size;
      continue;
    }
    const wanted = missingChunks?.get(c.id);
    if (only && !missingNotes!.has(c.id) && !wanted) continue;
    if (!only || missingNotes!.has(c.id))
      await withRetry(() => api.library.uploadNoteHeader(id, header, signal), signal);
    for (let i = 0; i < importChunkCount(c.bytes); i++) {
      if (only && !missingNotes!.has(c.id) && !wanted?.has(i)) continue;
      if (signal.aborted) throw cancelled();
      const chunk = body.subarray(i * IMPORT_CHUNK_BYTES, (i + 1) * IMPORT_CHUNK_BYTES);
      await withRetry(() => api.library.uploadChunk(id, c.id, i, chunk, signal), signal);
      progress(chunk.length);
    }
  }
  await sendBatch();
}

/**
 * Commit, retrying a lost reply. The server answers a repeated commit from
 * its receipt, so a retry never creates copies. Uploads reported missing are
 * sent again, at most twice. A stale preview becomes a "stale" error naming
 * the changed notes, so the dialog can refresh those choices.
 */
async function commitWithRecovery(
  id: string,
  units: Map<string, UploadUnit>,
  signal: AbortSignal,
): Promise<LibraryImportReceipt> {
  // The commit itself isn't cancellable: it's one transaction.
  const never = new AbortController().signal;
  for (let round = 0; ; round++) {
    try {
      return await withRetry(() => api.library.commitImport(id), never, true);
    } catch (error) {
      const e = error as ServerError;
      if (e.code === "IMPORT_INCOMPLETE" && round < 2) {
        const missing = (e.body?.missing ?? { notes: [], chunks: [] }) as LibraryImportStatus["missing"];
        await uploadAll(id, [...units.values()], signal, () => {}, missing, round + 1);
        continue;
      }
      if (e.code === "IMPORT_STALE")
        throw new LibraryImportError(
          "stale",
          "Notes changed since the preview, so nothing was imported. Review the import again.",
          Array.isArray(e.body?.notes) ? (e.body!.notes as string[]) : [],
        );
      if (error instanceof TypeError || isTransient(error)) {
        // Still unreachable after retries: ask where the job stands.
        const status = await api.library.importStatus(id).catch(() => null);
        if (status?.state === "committed" && status.receipt) return status.receipt;
        throw new LibraryImportError(
          "network",
          "Inkleaf couldn’t confirm the import. Open Import library again: notes that were imported are offered for reuse, never copied twice.",
        );
      }
      throw fromServer(error);
    }
  }
}
