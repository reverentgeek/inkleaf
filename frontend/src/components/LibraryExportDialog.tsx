import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import {
  MAX_NOTE_BYTES,
  utf8Encode,
  type LibraryExportJob,
} from "@inkleaf/library-archive";
import { useAppStore } from "../stores/appStore";
import { flushNote } from "../lib/saveNote";
import { abortable } from "../lib/abortable";
import type { NoteDraft } from "../lib/drafts";
import {
  chooseLibraryDestination,
  createBrowserDownloadSink,
  createNativeFileSink,
} from "../lib/fileIO";
import {
  LibraryExportError,
  exportLibraryArchive,
  type LibraryExportResult,
} from "../lib/libraryExport";

interface LibraryExportDialogProps {
  open: boolean;
  onClose: () => void;
}

type Phase =
  | { name: "options" }
  | { name: "flushing" }
  | { name: "drafts"; drafts: NoteDraft[] }
  | { name: "exporting"; done: number; total: number; job: LibraryExportJob | null }
  | { name: "done"; result: LibraryExportResult; fileName: string }
  | { name: "error"; message: string };

const draftLabels: Record<NoteDraft["state"], string> = {
  saving: "Still saving",
  error: "Save failed",
  conflict: "Changed elsewhere",
  recovered: "Recovered draft",
};

function plural(count: number, one: string, many = one + "s") {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return plural(bytes, "byte");
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function defaultFileName() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `inkleaf-library-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.zip`;
}

/**
 * Export every saved note as a portable ZIP. Pending saves are flushed first;
 * unsaved drafts are listed and never written into the archive.
 */
export default function LibraryExportDialog({
  open,
  onClose,
}: LibraryExportDialogProps) {
  // Mount fresh state on each open rather than resetting it in an effect,
  // which could overwrite a choice made before the effect ran.
  return open ? <ExportDialog onClose={onClose} /> : null;
}

const LIST_LIMIT = 20;

function NoteList({ items }: { items: string[] }) {
  return (
    <>
      <ul className="mt-1 max-h-40 overflow-y-auto list-disc pl-5 break-words">
        {items.slice(0, LIST_LIMIT).map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
      {items.length > LIST_LIMIT && (
        <p className="mt-1">And {plural(items.length - LIST_LIMIT, "more note")}.</p>
      )}
    </>
  );
}

function ExportDialog({ onClose }: { onClose: () => void }) {
  const notes = useAppStore((s) => s.notes);
  const trashNotes = useAppStore((s) => s.trashNotes);
  const syncStatus = useAppStore((s) => s.syncStatus);
  const [includeTrash, setIncludeTrash] = useState(false);
  const [phase, setPhase] = useState<Phase>({ name: "options" });
  const controller = useRef<AbortController | null>(null);
  const firstButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const trashId = useId();

  useEffect(() => {
    firstButton.current?.focus();
  }, [phase.name]);

  // Every step after an await checks this, so closing the dialog or pressing
  // Escape stops the flow before a download, a native dialog or a write.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);

  const close = useCallback(() => {
    controller.current?.abort();
    onClose();
  }, [onClose]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      // Escape cancels a running step before it closes anything.
      if (controller.current && !controller.current.signal.aborted)
        controller.current.abort();
      else close();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [close]);

  // Only the current run may change the dialog, so an abandoned one, such as
  // a save dialog answered late, can't disturb a later export.
  const isCurrent = (abort: AbortController) =>
    mounted.current && controller.current === abort;

  const runExport = useCallback(
    async (abort: AbortController) => {
      if (controller.current !== abort) controller.current?.abort();
      controller.current = abort;
      const fileName = defaultFileName();
      const cancelled = () =>
        new LibraryExportError("cancelled", "Export cancelled.");
      // Before the save dialog opens, so no second export can start.
      setPhase({ name: "exporting", done: 0, total: 0, job: null });
      try {
        // The snapshot is created only after a destination is chosen, so
        // time spent in the save dialog can't expire it.
        const chosen = isTauri()
          ? await abortable(chooseLibraryDestination(fileName), abort.signal, cancelled)
          : null;
        if (!isCurrent(abort) || abort.signal.aborted || (isTauri() && !chosen))
          throw cancelled();
        const result = await exportLibraryArchive({
          includeTrash,
          // Opened only after the snapshot passes its checks.
          openSink: async () =>
            chosen
              ? createNativeFileSink(chosen)
              : createBrowserDownloadSink(fileName),
          signal: abort.signal,
          onSnapshot: (job) =>
            isCurrent(abort) &&
            setPhase({
              name: "exporting",
              done: 0,
              total: job.counts.total,
              job,
            }),
          onProgress: (done, total) =>
            isCurrent(abort) &&
            setPhase((p) =>
              p.name === "exporting" ? { ...p, done, total } : p,
            ),
        });
        if (!isCurrent(abort)) return;
        setPhase({
          name: "done",
          result,
          fileName: chosen?.split(/[\\/]/).pop() || fileName,
        });
      } catch (error) {
        if (!isCurrent(abort)) return;
        if (error instanceof LibraryExportError && error.kind === "cancelled") {
          setPhase({ name: "options" });
          return;
        }
        setPhase({
          name: "error",
          message:
            error instanceof Error
              ? error.message
              : "Couldn’t export the library. Nothing was saved.",
        });
      } finally {
        if (controller.current === abort) controller.current = null;
      }
    },
    [includeTrash],
  );

  const start = useCallback(async () => {
    const abort = new AbortController();
    controller.current = abort;
    setPhase({ name: "flushing" });
    // Send pending edits now, then check what still differs from SQLite.
    const pending = Object.values(useAppStore.getState().drafts).filter(
      (d) => d.state === "saving",
    );
    await Promise.all(pending.map((d) => flushNote(d.note._id)));
    if (!isCurrent(abort)) return;
    if (abort.signal.aborted) {
      setPhase({ name: "options" });
      controller.current = null;
      return;
    }
    const remaining = Object.values(useAppStore.getState().drafts);
    if (remaining.length) {
      controller.current = null;
      setPhase({ name: "drafts", drafts: remaining });
    } else await runExport(abort);
  }, [runExport]);

  const busy = phase.name === "flushing" || phase.name === "exporting";
  const total = includeTrash
    ? notes.length + trashNotes.length
    : notes.length;
  // Saved notes over the note limit, such as ones pulled from Atlas, export
  // in full but can't be imported again.
  const overLimit = useMemo(
    () =>
      (includeTrash ? [...notes, ...trashNotes] : notes).filter(
        (n) =>
          n.markdown.length * 3 > MAX_NOTE_BYTES &&
          utf8Encode(n.markdown).length > MAX_NOTE_BYTES,
      ),
    [notes, trashNotes, includeTrash],
  );
  const button =
    "px-4 py-2 rounded-lg text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink-accent";
  const secondary = `${button} text-ink-text-tertiary hover:bg-ink-bg-secondary`;
  const primary = `${button} bg-ink-accent hover:bg-ink-accent-hover text-white disabled:opacity-50`;

  let syncNote: string | null = null;
  if (!syncStatus || !syncStatus.online)
    syncNote =
      "Atlas is offline. The archive uses notes saved on this device, including changes that haven’t synced.";
  else if (syncStatus.pendingPush > 0)
    syncNote = `${plural(syncStatus.pendingPush, "change")} ${syncStatus.pendingPush === 1 ? "is" : "are"} waiting to sync. The archive includes them because they’re saved on this device.`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div
        className="fixed inset-0 bg-black/60"
        onClick={busy ? undefined : close}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-library-export
        className="relative bg-ink-bg-primary border border-ink-border-strong rounded-xl shadow-2xl p-6 max-w-md w-full mx-4"
      >
        <h3
          id={titleId}
          className="text-lg font-semibold text-ink-text-primary"
        >
          Export library
        </h3>

        {phase.name === "options" && (
          <>
            <p className="mt-2 text-sm text-ink-text-muted">
              Save {plural(notes.length, "active note")} as Markdown files in
              a ZIP archive with a manifest of titles, tags and dates.
            </p>
            <label
              htmlFor={trashId}
              className="mt-4 flex items-start gap-2 text-sm text-ink-text-secondary"
            >
              <input
                id={trashId}
                type="checkbox"
                className="mt-0.5"
                checked={includeTrash}
                onChange={(e) => setIncludeTrash(e.target.checked)}
              />
              <span>
                Include {plural(trashNotes.length, "note")} in Trash
              </span>
            </label>
            <p className="mt-4 text-xs text-ink-text-muted">
              This exports current saved note content only. It isn’t a full
              device backup: revision history, unsaved drafts, embeddings,
              sync settings, saved searches and preferences are left out.
            </p>
            {syncNote && (
              <p className="mt-2 text-xs text-ink-text-muted">{syncNote}</p>
            )}
            {overLimit.length > 0 && (
              <div data-over-limit className="mt-2 text-xs text-ink-text-muted">
                <p>
                  {overLimit.length === 1
                    ? "This note is"
                    : `${overLimit.length.toLocaleString()} notes are`}{" "}
                  larger than the {MAX_NOTE_BYTES / 1024 / 1024} MB note limit. The archive
                  includes {overLimit.length === 1 ? "it" : "them"} in full, but Import
                  library will leave {overLimit.length === 1 ? "it" : "them"} out.
                </p>
                <NoteList items={overLimit.map((n) => n.title || "Untitled")} />
              </div>
            )}
            <div className="mt-5 flex justify-end gap-3">
              <button onClick={close} className={secondary}>
                Cancel
              </button>
              <button
                ref={firstButton}
                onClick={() => void start()}
                className={primary}
              >
                Export {plural(total, "note")}
              </button>
            </div>
          </>
        )}

        {phase.name === "flushing" && (
          <p role="status" className="mt-3 text-sm text-ink-text-muted">
            Saving pending edits…
          </p>
        )}

        {phase.name === "drafts" && (
          <>
            <p className="mt-2 text-sm text-ink-text-muted">
              {phase.drafts.length === 1
                ? "This note has changes that aren’t saved."
                : `${phase.drafts.length} notes have changes that aren’t saved.`}{" "}
              The archive can include only their last saved versions.
            </p>
            <ul
              aria-label="Notes with unsaved changes"
              className="mt-3 max-h-40 overflow-y-auto space-y-1 text-sm"
            >
              {phase.drafts.map((d) => (
                <li
                  key={d.note._id}
                  className="flex justify-between gap-3 text-ink-text-secondary"
                >
                  <span className="truncate">{d.note.title || "Untitled"}</span>
                  <span className="shrink-0 text-ink-text-muted">
                    {draftLabels[d.state]}
                  </span>
                </li>
              ))}
            </ul>
            <div className="mt-5 flex justify-end gap-3">
              <button
                ref={firstButton}
                onClick={() => setPhase({ name: "options" })}
                className={secondary}
              >
                Cancel
              </button>
              <button
                onClick={() => void runExport(new AbortController())}
                className={primary}
              >
                Export saved versions
              </button>
            </div>
          </>
        )}

        {phase.name === "exporting" && (
          <>
            <p role="status" className="mt-3 text-sm text-ink-text-muted">
              {phase.job
                ? `Exporting ${phase.done.toLocaleString()} of ${plural(phase.total, "note")}…`
                : "Preparing a snapshot of saved notes…"}
            </p>
            <progress
              className="mt-3 w-full"
              aria-label="Export progress"
              max={phase.total || 1}
              value={phase.done}
            />
            <div className="mt-5 flex justify-end">
              <button
                ref={firstButton}
                onClick={() => controller.current?.abort()}
                className={secondary}
              >
                Cancel export
              </button>
            </div>
          </>
        )}

        {phase.name === "done" && (
          <>
            <p role="status" className="mt-3 text-sm text-ink-text-secondary">
              Exported {plural(phase.result.manifest.notes.length, "note")}
              {phase.result.job.counts.trash
                ? ` (${phase.result.job.counts.trash.toLocaleString()} from Trash)`
                : ""}{" "}
              to {phase.fileName} · {formatBytes(phase.result.archiveBytes)}
            </p>
            {phase.result.job.overNoteLimit > 0 && (
              <p data-over-limit className="mt-2 text-xs text-ink-text-muted">
                {plural(phase.result.job.overNoteLimit, "note")} in this archive{" "}
                {phase.result.job.overNoteLimit === 1 ? "is" : "are"} larger than the{" "}
                {MAX_NOTE_BYTES / 1024 / 1024} MB note limit and can’t be imported again.
              </p>
            )}
            {phase.result.refused.length > 0 && (
              <div data-export-refused className="mt-2 text-xs text-ink-text-muted">
                <p>{plural(phase.result.refused.length, "note")} in this archive can’t be imported again:</p>
                <NoteList items={phase.result.refused.map((n) => `${n.title} ${n.reason}`)} />
              </div>
            )}
            {phase.result.maybeRefused.length > 0 && (
              <div data-export-maybe-refused className="mt-2 text-xs text-ink-text-muted">
                <p>{plural(phase.result.maybeRefused.length, "note")} in this archive may be left out by an import:</p>
                <NoteList items={phase.result.maybeRefused.map((n) => `${n.title} ${n.reason}`)} />
              </div>
            )}
            {phase.result.job.unsynced > 0 && (
              <p className="mt-2 text-xs text-ink-text-muted">
                {plural(phase.result.job.unsynced, "note")} in this archive{" "}
                {phase.result.job.unsynced === 1 ? "has" : "have"} saved
                changes that haven’t synced to Atlas yet.
              </p>
            )}
            <div className="mt-5 flex justify-end">
              <button ref={firstButton} onClick={close} className={primary}>
                Done
              </button>
            </div>
          </>
        )}

        {phase.name === "error" && (
          <>
            <p role="alert" className="mt-3 text-sm text-ink-danger">
              {phase.message}
            </p>
            <div className="mt-5 flex justify-end gap-3">
              <button onClick={close} className={secondary}>
                Close
              </button>
              <button
                ref={firstButton}
                onClick={() => setPhase({ name: "options" })}
                className={primary}
              >
                Try again
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
