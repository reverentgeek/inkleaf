import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { api } from "../api/client";
import { useAppStore } from "../stores/appStore";
import {
  IncompleteMarkdownExport,
  UnsafeReplacement,
  pickMarkdownFile,
  saveMarkdownFile,
} from "../lib/fileIO";
import {
  parseMarkdownFile,
  serializeNoteToMarkdown,
  noteToFileName,
} from "../lib/markdownFile";

/**
 * Import a `.md` file as a new note, export the active note to a `.md` file,
 * and open the library export dialog. These also fire from the native Tauri
 * File menu (`menu-import`, `menu-export`, `menu-export-library` and
 * `menu-import-library` events). Store reads go through `getState()` so the callbacks
 * stay stable for the menu-event listeners.
 */
export function useImportExport() {
  const activeNoteId = useAppStore((s) => s.activeNoteId);
  const [libraryExportOpen, setLibraryExportOpen] = useState(false);
  const openLibraryExport = useCallback(() => setLibraryExportOpen(true), []);
  const closeLibraryExport = useCallback(
    () => setLibraryExportOpen(false),
    [],
  );
  const [libraryImportOpen, setLibraryImportOpen] = useState(false);
  const openLibraryImport = useCallback(() => setLibraryImportOpen(true), []);
  const closeLibraryImport = useCallback(() => setLibraryImportOpen(false), []);

  const importFile = useCallback(async () => {
    try {
      const file = await pickMarkdownFile();
      if (!file) return;
      const parsed = parseMarkdownFile(file.content, file.name);
      const note = await api.notes.create({
        title: parsed.title,
        markdown: parsed.markdown,
        tags: parsed.tags,
        notebookId: "default",
      });
      useAppStore.getState().addNote(note);
    } catch (err) {
      useAppStore
        .getState()
        .showToast({
          message: "Couldn’t import this file. Check its size and permissions.",
        });
    }
  }, []);

  const exportActiveNote = useCallback(async () => {
    const { notes, drafts, activeNoteId } = useAppStore.getState();
    if (!activeNoteId) return;
    const note =
      drafts[activeNoteId]?.note ?? notes.find((n) => n._id === activeNoteId);
    if (!note) return;

    try {
      await saveMarkdownFile(
        noteToFileName(note),
        serializeNoteToMarkdown(note),
      );
    } catch (err) {
      useAppStore
        .getState()
        .showToast({
          message:
            err instanceof IncompleteMarkdownExport
              ? "Couldn’t finish exporting this note. The file you chose may be incomplete."
              : err instanceof UnsafeReplacement
                ? "Couldn’t safely replace that file, so it wasn’t changed. Export with a new name, or choose another folder."
                : "Couldn’t export this note. Check the destination. Any existing file wasn’t changed.",
        });
    }
  }, []);

  // Native File menu items (desktop) emit these events.
  useEffect(() => {
    if (!isTauri()) return;
    const subscriptions = import("@tauri-apps/api/event").then(({ listen }) =>
      Promise.all([
        listen("menu-import", () => importFile()),
        listen("menu-export", () => exportActiveNote()),
        listen("menu-export-library", () => openLibraryExport()),
        listen("menu-import-library", () => openLibraryImport()),
      ]),
    );
    void subscriptions.catch((err) =>
      console.error("File menu subscription failed", err),
    );
    return () => {
      void subscriptions.then(
        (items) => items.forEach((unlisten) => unlisten()),
        () => {},
      );
    };
  }, [importFile, exportActiveNote, openLibraryExport, openLibraryImport]);

  return {
    importFile,
    exportActiveNote,
    canExport: activeNoteId !== null,
    libraryExportOpen,
    openLibraryExport,
    closeLibraryExport,
    libraryImportOpen,
    openLibraryImport,
    closeLibraryImport,
  };
}
