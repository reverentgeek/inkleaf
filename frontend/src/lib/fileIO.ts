import { isTauri } from "@tauri-apps/api/core";
import { LibraryExportError, type ArchiveSink } from "./libraryExport";

export interface PickedFile {
  name: string;
  content: string;
}

const MARKDOWN_FILTER = { name: "Markdown", extensions: ["md", "markdown"] };

/**
 * Prompt the user to pick a Markdown file and return its contents.
 * Uses Tauri's native dialog + fs in the desktop app, and a hidden
 * `<input type="file">` in the browser (`pnpm dev`). Resolves to `null`
 * if the user cancels.
 */
export async function pickMarkdownFile(): Promise<PickedFile | null> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const { readTextFile } = await import("@tauri-apps/plugin-fs");
    const selected = await open({ multiple: false, filters: [MARKDOWN_FILTER] });
    if (typeof selected !== "string") return null;
    const content = await readTextFile(selected);
    const name = selected.split(/[\\/]/).pop() || "untitled.md";
    return { name, content };
  }

  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".md,.markdown,text/markdown";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, content: String(reader.result) });
      reader.onerror = () => resolve(null);
      reader.readAsText(file);
    };
    input.click();
  });
}

const errorText = (error: unknown) => String(error instanceof Error ? error.message : error);

/** A Markdown export failed partway through writing a new file. */
export class IncompleteMarkdownExport extends Error {}
/** The chosen file exists and can't be replaced without risking its content. */
export class UnsafeReplacement extends Error {}

type ExistingFile = { isFile: boolean; isSymlink: boolean; readonly: boolean; mode: number | null };

/** The file already at `path`, or null only if the system says there is none. */
async function existingFile(path: string): Promise<ExistingFile | null> {
  const { lstat } = await import("@tauri-apps/plugin-fs");
  try {
    return await lstat(path);
  } catch (error) {
    if (/\(os error 2\)$/.test(errorText(error))) return null;
    throw error;
  }
}

/**
 * Save text to a Markdown file the user chooses. Uses Tauri's native save
 * dialog + fs in the desktop app, and a Blob download in the browser.
 * Resolves to `true` if a file was written, `false` if the user cancelled.
 *
 * The desktop app writes a temporary file and renames it into place, so a
 * failed write leaves an existing file intact. The capability refuses the
 * temporary file in some places, such as on another volume. There it writes
 * new files directly and rejects with IncompleteMarkdownExport on failure. It
 * never opens an existing file for writing: one it can't replace by renaming,
 * including a symbolic link or a read-only file, rejects with
 * UnsafeReplacement.
 */
export async function saveMarkdownFile(defaultName: string, content: string): Promise<boolean> {
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const { writeTextFile } = await import("@tauri-apps/plugin-fs");
    const path = await save({ defaultPath: defaultName, filters: [MARKDOWN_FILTER] });
    if (!path) return false;
    const existing = await existingFile(path);
    if (existing && (!existing.isFile || existing.isSymlink || existing.readonly))
      throw new UnsafeReplacement("not a plain writable file");
    let sink: ArchiveSink;
    try {
      sink = await createNativeFileSink(
        path,
        existing?.mode ? existing.mode & 0o777 : undefined,
      );
    } catch (error) {
      // Only the app's own file scope leads here. Any refusal by the file
      // system would affect a direct write too.
      if (!(error instanceof RestrictedLocation)) throw error;
      if (existing) throw new UnsafeReplacement("no temporary file here");
      try {
        // createNew: never truncate a file that appeared since the check.
        await writeTextFile(path, content, { createNew: true });
      } catch (failure) {
        // Refused before the file was created, so nothing changed.
        if (/^(forbidden path|failed to open)/i.test(errorText(failure))) throw failure;
        throw new IncompleteMarkdownExport("incomplete");
      }
      return true;
    }
    try {
      await sink.write(new TextEncoder().encode(content));
      await sink.close();
    } catch (error) {
      await sink.abort();
      throw error;
    }
    return true;
  }

  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = defaultName;
  a.click();
  URL.revokeObjectURL(url);
  return true;
}

const ZIP_FILTER = { name: "Inkleaf library", extensions: ["zip"] };

/**
 * Ask where to save a library archive in the desktop app. Resolves to `null`
 * if the user cancels. Browsers download instead, so they never call this.
 */
export async function chooseLibraryDestination(
  defaultName: string,
): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({ defaultPath: defaultName, filters: [ZIP_FILTER] });
  return typeof path === "string" && path ? path : null;
}

export interface PickedArchive {
  /** File name only, never the full path. */
  name: string;
  bytes: Uint8Array;
}

/** The chosen file is larger than any archive Inkleaf can import. */
export class ArchiveTooLarge extends Error {}

/**
 * Prompt for a library archive and read its bytes. The desktop app uses the
 * native open dialog, then `stat` and a binary read of the path the dialog
 * granted; no other path is readable this way. The browser uses a file
 * input. Resolves to `null`
 * if the user cancels. Rejects with ArchiveTooLarge above `maxBytes`, before
 * reading in the browser.
 */
export async function pickLibraryArchive(maxBytes: number): Promise<PickedArchive | null> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const { readFile, stat } = await import("@tauri-apps/plugin-fs");
    const selected = await open({ multiple: false, filters: [ZIP_FILTER] });
    if (typeof selected !== "string") return null;
    // Check the size before reading, so a huge file fails at once. Both
    // calls work only on the path the dialog just granted.
    if ((await stat(selected)).size > maxBytes) throw new ArchiveTooLarge("too large");
    const bytes = await readFile(selected);
    if (bytes.length > maxBytes) throw new ArchiveTooLarge("too large");
    return { name: selected.split(/[\\/]/).pop() || "library.zip", bytes };
  }

  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,application/zip";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      if (file.size > maxBytes) return reject(new ArchiveTooLarge("too large"));
      file.arrayBuffer().then(
        (buffer) => resolve({ name: file.name, bytes: new Uint8Array(buffer) }),
        reject,
      );
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

function triggerDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  // Large downloads can still be reading the URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Browser destination: collect chunks into Blobs, which the browser may keep
 * on disk, and download only after the archive is complete.
 */
export function createBrowserDownloadSink(fileName: string): ArchiveSink {
  let blobs: Blob[] = [];
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  const fold = () => {
    if (!pending.length) return;
    blobs.push(new Blob(pending as BlobPart[]));
    pending = [];
    pendingBytes = 0;
  };
  return {
    async write(chunk) {
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes >= 8 * 1024 * 1024) fold();
    },
    async close() {
      fold();
      const archive = new Blob(blobs, { type: "application/zip" });
      blobs = [];
      triggerDownload(archive, fileName);
    },
    async abort() {
      blobs = [];
      pending = [];
    },
  };
}

// Anchored, because a refusal also quotes the path.
const FORBIDDEN = /^(forbidden path|\S+ not allowed)/i;

// Tauri fs errors arrive as strings. Report the cause, never the path.
function nativeWriteError(error: unknown): LibraryExportError {
  if (error instanceof LibraryExportError) return error;
  const text = errorText(error);
  // The plugin quotes the path before the cause. Folder names aren't causes.
  const cause = text.split(" with error: ").pop()!;
  if (FORBIDDEN.test(text))
    return new LibraryExportError(
      "permission",
      "Inkleaf can’t write to that location. Your existing files weren’t changed.",
    );
  if (/os error (1|13|30)\b|permission denied|operation not permitted|read-only/i.test(cause))
    return new LibraryExportError(
      "permission",
      "Inkleaf doesn’t have permission to write there. Choose another folder. Your existing files weren’t changed.",
    );
  if (/os error 28\b|no space|disk full|quota/i.test(cause))
    return new LibraryExportError(
      "space",
      "There isn’t enough disk space for the archive. Your existing files weren’t changed.",
    );
  return new LibraryExportError(
    "write",
    "Couldn’t write the archive. Your existing files weren’t changed.",
  );
}

const incomplete = () =>
  new LibraryExportError(
    "write",
    "The archive wasn’t written completely. Your existing files weren’t changed.",
  );

/** The app's file scope, not the file system, refused the temporary file. */
class RestrictedLocation extends LibraryExportError {}

/** Suffix of in-progress archives. The capability allows only these paths. */
export const PARTIAL_SUFFIX = ".inkleaf-partial";

/**
 * Desktop destination: stream into a temporary `<name>.<random>.inkleaf-partial`
 * file beside the chosen path, check that every byte arrived, then rename it
 * over the destination. The destination is never opened, truncated or
 * removed, so a cancelled or failed export leaves an existing file intact.
 *
 * The capability grants open, stat, rename and remove only on `*.inkleaf-partial`
 * files inside `$HOME`, outside hidden folders. The save dialog grants the
 * chosen file itself, which the final rename needs. Elsewhere the temporary
 * file is refused and the export stops before writing anything.
 */
export async function createNativeFileSink(
  destination: string,
  mode?: number,
): Promise<ArchiveSink> {
  const fs = await import("@tauri-apps/plugin-fs");
  const cut =
    Math.max(destination.lastIndexOf("/"), destination.lastIndexOf("\\")) + 1;
  const random = crypto.getRandomValues(new Uint32Array(2)).join("");
  // Long names leave no room for the suffix within the 255-byte limit.
  const stem = [...destination.slice(cut)].slice(0, 50).join("");
  const temp = `${destination.slice(0, cut)}${stem}.${random}${PARTIAL_SUFFIX}`;
  if (!stem) throw nativeWriteError("missing file name");
  let handle: Awaited<ReturnType<typeof fs.open>> | null;
  try {
    handle = await fs.open(temp, { write: true, createNew: true, mode });
  } catch (error) {
    if (FORBIDDEN.test(errorText(error)))
      throw new RestrictedLocation(
        "permission",
        "Inkleaf can save a library archive only in a folder inside your home folder that isn’t hidden. Choose another folder. Your existing files weren’t changed.",
      );
    throw nativeWriteError(error);
  }
  let written = 0;
  let published = false;
  return {
    async write(chunk) {
      try {
        let offset = 0;
        while (offset < chunk.length) {
          const count = await handle!.write(chunk.subarray(offset));
          if (!count) throw incomplete();
          offset += count;
        }
        written += chunk.length;
      } catch (error) {
        throw nativeWriteError(error);
      }
    },
    async close() {
      try {
        await handle!.close();
        handle = null;
        if ((await fs.stat(temp)).size !== written) throw incomplete();
        await fs.rename(temp, destination);
        published = true;
      } catch (error) {
        throw nativeWriteError(error);
      }
    },
    async abort() {
      if (published) return;
      try {
        await handle?.close();
      } catch {
        // Already closed or the resource was dropped.
      }
      handle = null;
      try {
        await fs.remove(temp);
      } catch {
        // Never created, or already gone.
      }
    },
  };
}
