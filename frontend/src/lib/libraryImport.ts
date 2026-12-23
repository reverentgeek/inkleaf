// Library import in the webview: read and verify the archive, ask Express
// for a preview, then upload the confirmed notes and commit them at once.
// The webview never logs note bodies, titles or archive paths.
import {
  IMPORT_BATCH_MAX_NOTES,
  IMPORT_CHUNK_BYTES,
  IMPORT_MAX_TARGETS,
  IMPORT_REQUEST_LIMIT_BYTES,
  describeManifestIssue,
  importChunkCount,
  importRequestBytes,
  noteMetadataBytes,
  utf8DecodeExact,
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
import { mayContainBoundNoteLinks } from "@inkleaf/note-links";
import { api } from "../api/client";
import { abortable } from "./abortable";
import { TOO_COMPLEX, TOO_MANY_TARGETS, importRefusal } from "./importRules";
import {
  WorkerStopped,
  WorkerTimeout,
  WorkerUnavailable,
  retryImportScanWorker,
  scanImportTargets,
} from "./workerClient";

export type LibraryImportErrorKind =
  | "cancelled"
  | "format"
  | "stale"
  | "unreadable"
  | "expired"
  | "busy"
  | "corrupt"
  | "server"
  | "network"
  /** The commit may have landed: every reply was lost. */
  | "unconfirmed";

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

export const cancelledImport = () =>
  new LibraryImportError("cancelled", "Import cancelled. Nothing was imported.");
const cancelled = cancelledImport;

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
  deletedAt: string | null;
  reason: string;
}

export interface ArchiveAnalysis {
  fileName: string;
  exportedAt: string;
  candidates: ImportCandidate[];
  rejected: RejectedNote[];
}

/**
 * Lets the page paint and handle input after about a frame of work. Browsers
 * clamp nested timers to 4 ms, so yielding after every note would spend most
 * of a large library's import waiting.
 */
function frameYielder() {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < 16) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    last = performance.now();
  };
}

/**
 * The exact text of a verified body. A plain TextDecoder would drop a leading
 * byte order mark, and the text would no longer match its size and SHA-256.
 */
function bodyText(body: Uint8Array): string {
  const text = utf8DecodeExact(body);
  // The reader already rejected malformed UTF-8.
  if (text === null)
    throw new LibraryImportError("corrupt", "A note’s text isn’t valid UTF-8. Nothing was imported.");
  return text;
}

/**
 * Move notes the server couldn't read links in to the rejected list, so the
 * rest can still be imported. Links to them become placeholders.
 */
export function rejectUnreadable(analysis: ArchiveAnalysis, ids: string[]): ArchiveAnalysis {
  const unreadable = new Set(ids);
  return {
    ...analysis,
    candidates: analysis.candidates.filter((c) => !unreadable.has(c.id)),
    rejected: [
      ...analysis.rejected,
      ...analysis.candidates
        .filter((c) => unreadable.has(c.id))
        .map((c) => ({ id: c.id, title: c.title, deletedAt: c.deletedAt, reason: TOO_COMPLEX })),
    ],
  };
}

/**
 * Why a note's links weren't checked. Only a timeout or an error from the
 * scan itself says anything about the note.
 */
function scanFailure(error: unknown): string {
  if (error instanceof WorkerUnavailable)
    return "has links that couldn’t be checked because the link checker didn’t start. Choose the archive again to retry";
  if (error instanceof WorkerStopped)
    return "has links that couldn’t be checked because the link checker stopped. Choose the archive again to retry";
  if (error instanceof WorkerTimeout) return "has links that couldn’t be checked in time";
  return TOO_COMPLEX;
}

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
  const pause = frameYielder();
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
  // An earlier import's failed load must not make this one skip the worker.
  retryImportScanWorker();
  for (const note of contents.manifest.notes) {
    await pause();
    if (signal.aborted) throw cancelled();
    const body = contents.bodies.get(note.id)!;
    const { path: _path, ...fields } = note;
    const reject = (reason: string) =>
      rejected.push({ id: note.id, title: note.title, deletedAt: note.deletedAt, reason });
    const refusal = importRefusal(note, () => bodyText(body));
    if (refusal) {
      reject(refusal);
      continue;
    }
    let targets: string[] = [];
    const text = bodyText(body);
    if (mayContainBoundNoteLinks(text)) {
      try {
        // A scan can take 30 seconds. Cancelling stops it at once, so it
        // can't delay the next import.
        targets = await scanImportTargets(text, { signal });
      } catch (error) {
        if (signal.aborted) throw cancelled();
        reject(scanFailure(error));
        continue;
      }
      if (signal.aborted) throw cancelled();
      if (targets.length > IMPORT_MAX_TARGETS) {
        reject(TOO_MANY_TARGETS);
        continue;
      }
    }
    candidates.push({ ...fields, targets, body });
  }
  // An archive without notes never enters the loop.
  if (signal.aborted) throw cancelled();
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
    let receiptSeq: number | null = null;
    let consistent = true;
    for (const batch of previewBatches(analysis.candidates)) {
      if (signal.aborted) throw cancelled();
      const response = await withRetry(() => api.library.previewImport(batch, signal), signal);
      if (signal.aborted) throw cancelled();
      if (receiptSeq !== null && response.receiptSeq !== receiptSeq) {
        consistent = false;
        break;
      }
      receiptSeq = response.receiptSeq;
      for (const result of response.notes) results.set(result.id, result);
    }
    if (consistent) return { receiptSeq: receiptSeq ?? 0, results };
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
  /** Reused notes linking to another version of a note this plan imports or reuses. */
  reuseWarnings: string[];
  /** Reused notes with a link that leads to no note, before and after this plan. */
  reuseBroken: string[];
}

/** The default choice for a note: new notes import, exact repeats reuse. */
export function defaultChoice(result: LibraryImportPreviewResult): ImportChoice | null {
  if (result.status === "new") return "import";
  if (result.status === "exact") return "reuse";
  return null;
}

/**
 * Choices that still mean the same after a new preview. Leaving a note out
 * always does. Importing or reusing it was chosen against one local note, so
 * a note that matches another one now, or another version, starts over: a
 * new note that arrived meanwhile must not be copied because it was new.
 */
export function keepChoices(
  choices: Map<string, ImportChoice>,
  before: ImportPreview,
  after: ImportPreview,
): Map<string, ImportChoice> {
  const basis = (preview: ImportPreview, id: string) => {
    const result = preview.results.get(id);
    return result && [result.status, result.local?.id, result.local?.updatedAt].join();
  };
  return new Map(
    [...choices].filter(
      ([id, choice]) => choice === "skip" || basis(before, id) === basis(after, id),
    ),
  );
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
    reuseBroken: [],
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
      // Reuse doesn't rewrite the local note, so its links lead where the
      // import that wrote it, or the archive for a same-ID note, put them.
      const missing = new Set(result.missingTargets);
      let other = false;
      let broken = false;
      for (const t of c.targets) {
        const stored = result.previousTargets ? result.previousTargets[t] : t;
        const target = preview.results.get(t);
        const choice = action.get(t);
        // Null for a copy, whose fresh ID never matches a stored link.
        const planned = choice === "reuse" ? target!.local!.id : target?.placeholder ?? null;
        const used = choice === "reuse" || choice === "import";
        if (!stored || (used && planned === stored)) continue;
        if (missing.has(t)) broken = true;
        else if (used) other = true;
      }
      if (other) plan.reuseWarnings.push(c.id);
      if (broken) plan.reuseBroken.push(c.id);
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
      const wait = new Promise<void>((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      await abortable(wait, signal, cancelled);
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
    case "IMPORT_NOTE_UNREADABLE":
      return new LibraryImportError(
        "unreadable",
        e.message,
        Array.isArray(e.body?.notes) ? (e.body.notes as string[]) : [],
      );
    case "IMPORT_CORRUPT":
      return new LibraryImportError("corrupt", e.message);
  }
  // Without a code, the message is technical: "Internal server error", or
  // what a JSON parser says about a reply that was cut off.
  if (!e?.code)
    return new LibraryImportError(
      "server",
      "The local server hit a problem, so nothing was imported. Try again. If it keeps happening, restart Inkleaf and its local server.",
    );
  return new LibraryImportError(
    "server",
    e.message || "The import failed. Nothing was imported.",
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
  const entries: LibraryImportJobEntry[] = [];
  const pause = frameYielder();
  for (const { candidate, action, result } of plan.entries) {
    await pause();
    if (signal.aborted) throw cancelled();
    let upload: LibraryImportJobEntry["upload"] = null;
    if (action === "import") {
      const chunks =
        candidate.bytes > 0 &&
        importRequestBytes(asRecord(candidate, bodyText(candidate.body))) > IMPORT_REQUEST_LIMIT_BYTES;
      units.set(candidate.id, { candidate, chunks });
      upload = chunks ? "chunks" : "batch";
    }
    entries.push({
      id: candidate.id,
      action,
      fingerprint: result.fingerprint,
      bytes: candidate.bytes,
      upload,
      observed: {
        status: result.status,
        localId: result.local?.id ?? null,
        localUpdatedAt: result.local?.updatedAt ?? null,
        placeholder: result.placeholder,
      },
    });
  }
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
      const note: LibraryImportNote = { ...header, markdown: bodyText(body) };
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
      if (!e.code?.startsWith("IMPORT_")) {
        // The server didn't say what happened, and the import may be saved:
        // ask where it stands.
        let status: LibraryImportStatus | null = null;
        try {
          status = await withRetry(() => api.library.importStatus(id), never, true);
        } catch (gone) {
          // No receipt and no open job: it was never saved.
          if ((gone as ServerError).code === "IMPORT_NOT_FOUND") throw fromServer(gone);
        }
        if (status?.state === "committed" && status.receipt) return status.receipt;
        if (status?.state === "uploading") throw fromServer(error);
        // Asking again joins a commit that is still running.
        if (status?.state === "committing" && round < 2) continue;
        throw new LibraryImportError(
          "unconfirmed",
          "Inkleaf couldn’t confirm the import. Open Import library again: notes that were imported are offered for reuse, never copied twice.",
        );
      }
      throw fromServer(error);
    }
  }
}
