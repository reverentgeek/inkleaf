import { Zip, ZipDeflate } from "fflate";
import {
  LIBRARY_ARCHIVE_FORMAT,
  LIBRARY_ARCHIVE_LIMITS,
  LIBRARY_ARCHIVE_VERSION,
  MANIFEST_PATH,
  MAX_NOTE_BYTES,
  bodyDigest,
  describeManifestIssue,
  manifestEntry,
  manifestNoteBytes,
  pathKey,
  serializeManifest,
  validateLibraryManifest,
  type LibraryExportJob,
  type LibraryManifest,
  type LibraryManifestNote,
} from "@inkleaf/library-archive";
import { api } from "../api/client";
import { TOO_MANY_TARGETS, importRefusal, mayExceedTargets } from "./importRules";

/**
 * Destination for archive bytes. The browser collects a Blob; the desktop app
 * streams to a temporary file and renames it into place.
 */
export interface ArchiveSink {
  /** Persist every byte of `chunk`, in order, or throw. */
  write(chunk: Uint8Array): Promise<void>;
  /** Publish the finished archive at its destination. */
  close(): Promise<void>;
  /** Discard partial output. Never throws. */
  abort(): Promise<void>;
}

export type LibraryExportErrorKind =
  | "cancelled"
  | "too-large"
  | "busy"
  | "expired"
  | "invalid"
  | "permission"
  | "space"
  | "write"
  | "changed"
  | "server";

export class LibraryExportError extends Error {
  constructor(
    readonly kind: LibraryExportErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "LibraryExportError";
  }
}

export interface LibraryExportResult {
  job: LibraryExportJob;
  manifest: LibraryManifest;
  archiveBytes: number;
  /**
   * Archived notes an import leaves out, except ones over the note limit,
   * which `job.overNoteLimit` counts.
   */
  refused: ArchivedNoteWarning[];
  /** Archived notes an import may leave out, once it parses their links. */
  maybeRefused: ArchivedNoteWarning[];
}

export interface ArchivedNoteWarning {
  title: string;
  /** Completes a sentence that starts with the title. */
  reason: string;
}

/** A title short enough for a message. */
function shortTitle(title: string) {
  const start = Array.from(title.slice(0, 200));
  return start.length > 60 ? start.slice(0, 60).join("") + "…" : start.join("") || "Untitled";
}

const MB = 1024 * 1024;

function fromServer(error: unknown): LibraryExportError {
  if (error instanceof LibraryExportError) return error;
  if (error instanceof DOMException && error.name === "AbortError")
    return new LibraryExportError("cancelled", "Export cancelled.");
  const status = (error as { status?: number }).status;
  if (status === 422)
    return new LibraryExportError(
      "invalid",
      `${(error as Error).message} Nothing was saved.`,
    );
  if (status === 507)
    return new LibraryExportError(
      "space",
      "There isn’t enough disk space to prepare the export. Free some space and try again. Nothing was saved.",
    );
  if (status === 413)
    return new LibraryExportError(
      "too-large",
      `This library is larger than one archive supports (${LIBRARY_ARCHIVE_LIMITS.maxNotes.toLocaleString()} notes or ${LIBRARY_ARCHIVE_LIMITS.maxBodyBytes / MB} MB of Markdown). Nothing was saved.`,
    );
  if (status === 429)
    return new LibraryExportError(
      "busy",
      "Another library export is still running. Finish or cancel it first.",
    );
  if (status === 404 || status === 409)
    return new LibraryExportError(
      "expired",
      "The export stopped before it finished. Nothing was saved. Start the export again.",
    );
  return new LibraryExportError(
    "server",
    "Couldn’t read the saved library. Check that Inkleaf’s local server is running. Nothing was saved.",
  );
}

// Import refuses a larger manifest, so stop before the archive is complete.
function manifestTooLarge(largest: LibraryManifestNote | null) {
  const name = shortTitle(largest?.title ?? "");
  return new LibraryExportError(
    "too-large",
    `The titles, tags and dates in this library take more than the ${LIBRARY_ARCHIVE_LIMITS.maxManifestBytes / MB} MB one archive can hold. Nothing was saved. Shorten unusually long titles or tags, starting with “${name}”, then try again.`,
  );
}

// ZIP stores local DOS times between 1980 and 2099.
function zipTime(iso: string): Date {
  const time = new Date(iso);
  const earliest = new Date(1980, 0, 2);
  const latest = new Date(2099, 11, 30);
  return time < earliest ? earliest : time > latest ? latest : time;
}

// A dropped connection loses the reply, not the page. Ask once more for the
// same cursor, which the server serves again.
async function readPage(id: string, cursor: string, signal: AbortSignal) {
  try {
    return await api.library.exportPage(id, cursor, signal);
  } catch (error) {
    if (!(error instanceof TypeError) || signal.aborted) throw error;
    return api.library.exportPage(id, cursor, signal);
  }
}

/**
 * Snapshot the saved library on Express and stream it as format v1:
 * compressed UTF-8 bodies under `notes/`, then `manifest.json`. Bodies are
 * the exact saved bytes. The sink opens only after the snapshot passes its
 * size and validity checks. Any failure, including cancellation, aborts the
 * sink before rethrowing, so no partial archive reaches the destination. The
 * snapshot is released in every case.
 */
export async function exportLibraryArchive(options: {
  includeTrash: boolean;
  openSink: (job: LibraryExportJob) => Promise<ArchiveSink>;
  signal: AbortSignal;
  onSnapshot?: (job: LibraryExportJob) => void;
  onProgress?: (done: number, total: number) => void;
}): Promise<LibraryExportResult> {
  const { signal } = options;
  let sink: ArchiveSink | null = null;
  const encoder = new TextEncoder();
  const queue: Uint8Array[] = [];
  let zipError: Error | null = null;
  let finished = false;
  let archiveBytes = 0;
  const zip = new Zip((error, chunk, final) => {
    if (error) zipError = error;
    else queue.push(chunk);
    if (final) finished = true;
  });
  const flush = async () => {
    if (zipError) throw zipError;
    while (queue.length) {
      const chunk = queue.shift()!;
      await sink!.write(chunk);
      archiveBytes += chunk.length;
    }
  };
  const add = async (path: string, bytes: Uint8Array, mtime: Date) => {
    const file = new ZipDeflate(path, { level: 6 });
    file.mtime = mtime;
    zip.add(file);
    file.push(bytes, true);
    await flush();
  };
  const checkCancelled = () => {
    if (signal.aborted)
      throw new LibraryExportError("cancelled", "Export cancelled.");
  };

  let job: LibraryExportJob | null = null;
  // Closing or reloading the window runs no finally block, so release the
  // snapshot as the page goes away.
  const releaseOnExit = () => {
    if (job) api.library.releaseExportOnExit(job.id);
  };
  window.addEventListener("pagehide", releaseOnExit);
  try {
    job = await api.library.createExport(options.includeTrash, signal);
    checkCancelled();
    sink = await options.openSink(job);
    checkCancelled();
    options.onSnapshot?.(job);
    const notes: LibraryManifestNote[] = [];
    const paths = new Set<string>();
    let bodyBytes = 0;
    let manifestBytes = 0;
    let largest: LibraryManifestNote | null = null;
    let largestBytes = 0;
    const refused: ArchivedNoteWarning[] = [];
    const maybeRefused: ArchivedNoteWarning[] = [];
    let cursor: string | null = job.cursor;
    options.onProgress?.(0, job.counts.total);
    while (cursor !== null) {
      checkCancelled();
      const page = await readPage(job.id, cursor, signal);
      for (const record of page.notes) {
        checkCancelled();
        const bytes = encoder.encode(record.markdown);
        // Hash the exact bytes written to the archive.
        const entry = manifestEntry(record, await bodyDigest(bytes));
        const key = pathKey(entry.path);
        if (paths.has(key))
          throw new LibraryExportError(
            "invalid",
            "Two notes would share a file name in the archive. Nothing was saved.",
          );
        paths.add(key);
        bodyBytes += bytes.length;
        if (
          notes.length >= LIBRARY_ARCHIVE_LIMITS.maxNotes ||
          bodyBytes > LIBRARY_ARCHIVE_LIMITS.maxBodyBytes
        )
          throw fromServer({ status: 413 });
        const entryBytes = manifestNoteBytes(entry);
        manifestBytes += entryBytes;
        if (entryBytes > largestBytes) {
          largest = entry;
          largestBytes = entryBytes;
        }
        if (manifestBytes > LIBRARY_ARCHIVE_LIMITS.maxManifestBytes)
          throw manifestTooLarge(largest);
        // The server counts notes over the body limit.
        if (bytes.length <= MAX_NOTE_BYTES) {
          const reason = importRefusal(entry, () => record.markdown);
          const title = shortTitle(entry.title);
          if (reason) refused.push({ title, reason });
          else if (mayExceedTargets(record.markdown))
            maybeRefused.push({ title, reason: `may ${TOO_MANY_TARGETS.replace("links", "link")}` });
        }
        await add(entry.path, bytes, zipTime(record.updatedAt));
        notes.push(entry);
        options.onProgress?.(notes.length, job.counts.total);
      }
      cursor = page.nextCursor;
    }
    if (notes.length !== job.counts.total || bodyBytes !== job.bodyBytes)
      throw new LibraryExportError(
        "invalid",
        "The saved library changed size during export. Nothing was saved. Start the export again.",
      );

    const manifest: LibraryManifest = {
      format: LIBRARY_ARCHIVE_FORMAT,
      version: LIBRARY_ARCHIVE_VERSION,
      exportedAt: job.snapshotAt,
      includesTrash: job.includesTrash,
      notes,
    };
    const validation = validateLibraryManifest(manifest);
    if (!validation.ok)
      throw new LibraryExportError(
        "invalid",
        `The archive manifest is invalid. ${describeManifestIssue(validation.issues[0])}. Nothing was saved.`,
      );
    checkCancelled();
    const manifestData = encoder.encode(serializeManifest(manifest));
    // The running total leaves out the few bytes around the note list.
    if (manifestData.length > LIBRARY_ARCHIVE_LIMITS.maxManifestBytes)
      throw manifestTooLarge(largest);
    await add(
      MANIFEST_PATH,
      manifestData,
      zipTime(job.snapshotAt),
    );
    zip.end();
    await flush();
    if (!finished)
      throw new LibraryExportError(
        "invalid",
        "The archive didn’t finish. Nothing was saved.",
      );
    checkCancelled();
    await sink.close();
    return { job, manifest, archiveBytes, refused, maybeRefused };
  } catch (error) {
    zip.terminate();
    await sink?.abort();
    throw fromServer(error);
  } finally {
    window.removeEventListener("pagehide", releaseOnExit);
    // The server keeps a finished snapshot for retries until it's released.
    if (job) await api.library.cancelExport(job.id).catch(() => {});
  }
}
