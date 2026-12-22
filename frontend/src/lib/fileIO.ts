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

/**
 * Save text to a Markdown file the user chooses. Uses Tauri's native save
 * dialog + fs in the desktop app, and a Blob download in the browser.
 * Resolves to `true` if a file was written, `false` if the user cancelled.
 */
export async function saveMarkdownFile(defaultName: string, content: string): Promise<boolean> {
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const { writeTextFile } = await import("@tauri-apps/plugin-fs");
    const path = await save({ defaultPath: defaultName, filters: [MARKDOWN_FILTER] });
    if (!path) return false;
    await writeTextFile(path, content);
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

const FORBIDDEN = /forbidden path|not allowed|denied by scope/i;

// Tauri fs errors arrive as strings. Report the cause, never the path.
function nativeWriteError(error: unknown): LibraryExportError {
  if (error instanceof LibraryExportError) return error;
  const text = String(error instanceof Error ? error.message : error);
  if (FORBIDDEN.test(text))
    return new LibraryExportError(
      "permission",
      "Inkleaf can’t write to that location. Your existing files weren’t changed.",
    );
  if (/os error (1|13|30)\b|permission denied|operation not permitted|read-only/i.test(text))
    return new LibraryExportError(
      "permission",
      "Inkleaf doesn’t have permission to write there. Choose another folder. Your existing files weren’t changed.",
    );
  if (/os error 28\b|no space|disk full|quota/i.test(text))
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
): Promise<ArchiveSink> {
  const fs = await import("@tauri-apps/plugin-fs");
  const cut =
    Math.max(destination.lastIndexOf("/"), destination.lastIndexOf("\\")) + 1;
  const random = crypto.getRandomValues(new Uint32Array(2)).join("");
  const temp = `${destination}.${random}${PARTIAL_SUFFIX}`;
  if (!destination.slice(cut)) throw nativeWriteError("missing file name");
  let handle: Awaited<ReturnType<typeof fs.open>> | null;
  try {
    handle = await fs.open(temp, { write: true, createNew: true });
  } catch (error) {
    if (FORBIDDEN.test(String(error)))
      throw new LibraryExportError(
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
