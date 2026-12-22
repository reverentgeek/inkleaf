import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type RefObject,
} from "react";
import { isTauri } from "@tauri-apps/api/core";
import {
  IMPORT_REQUEST_LIMIT_BYTES,
  type ImportSizeReport,
  type LibraryExportJob,
} from "@inkleaf/library-archive";
import { useAppStore } from "../stores/appStore";
import { flushNote } from "../lib/saveNote";
import type { NoteDraft } from "../lib/drafts";
import {
  chooseLibraryDestination,
  createBrowserDownloadSink,
  createNativeFileSink,
} from "../lib/fileIO";
import {
  LibraryExportError,
  checkImportSizes,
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
  | { name: "checking" }
  | { name: "oversized"; report: ImportSizeReport }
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

function ExportDialog({ onClose }: { onClose: () => void }) {
  const notes = useAppStore((s) => s.notes);
  const trashNotes = useAppStore((s) => s.trashNotes);
  const syncStatus = useAppStore((s) => s.syncStatus);
  const [includeTrash, setIncludeTrash] = useState(false);
  const [phase, setPhase] = useState<Phase>({ name: "options" });
  const controller = useRef<AbortController | null>(null);
  // Settles the oversized-note question: true continues, false cancels.
  const decide = useRef<((proceed: boolean) => void) | null>(null);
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

  const stopped = (abort: AbortController) =>
    !mounted.current || abort.signal.aborted;

  const runExport = useCallback(
    async (abort: AbortController) => {
      controller.current = abort;
      const fileName = defaultFileName();
      const cancelled = () =>
        new LibraryExportError("cancelled", "Export cancelled.");
      try {
        // A read-only size check comes before the save dialog. The snapshot
        // is created only after a destination is chosen, so time spent in
        // either dialog can't expire it.
        setPhase({ name: "checking" });
        const accepted = await checkImportSizes(includeTrash, abort.signal);
        if (stopped(abort)) throw cancelled();
        if (accepted.count > 0) {
          const proceed = await new Promise<boolean>((resolve) => {
            const settle = (value: boolean) => {
              abort.signal.removeEventListener("abort", onAbort);
              decide.current = null;
              resolve(value);
            };
            const onAbort = () => settle(false);
            abort.signal.addEventListener("abort", onAbort);
            decide.current = settle;
            setPhase({ name: "oversized", report: accepted });
          });
          if (!proceed || stopped(abort)) throw cancelled();
        }
        const chosen = isTauri()
          ? await chooseLibraryDestination(fileName)
          : null;
        if (stopped(abort) || (isTauri() && !chosen)) throw cancelled();
        setPhase({ name: "exporting", done: 0, total: 0, job: null });
        const result = await exportLibraryArchive({
          includeTrash,
          acceptedTooLarge: accepted,
          // Opened only after the snapshot passes its checks.
          openSink: async () =>
            chosen
              ? createNativeFileSink(chosen)
              : createBrowserDownloadSink(fileName),
          signal: abort.signal,
          onSnapshot: (job) =>
            setPhase({
              name: "exporting",
              done: 0,
              total: job.counts.total,
              job,
            }),
          onProgress: (done, total) =>
            setPhase((p) =>
              p.name === "exporting" ? { ...p, done, total } : p,
            ),
        });
        if (!mounted.current) return;
        setPhase({
          name: "done",
          result,
          fileName: chosen?.split(/[\\/]/).pop() || fileName,
        });
      } catch (error) {
        if (!mounted.current) return;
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
    if (stopped(abort)) {
      if (mounted.current) setPhase({ name: "options" });
      if (controller.current === abort) controller.current = null;
      return;
    }
    const remaining = Object.values(useAppStore.getState().drafts);
    if (remaining.length) {
      controller.current = null;
      setPhase({ name: "drafts", drafts: remaining });
    } else await runExport(abort);
  }, [runExport]);

  const busy =
    phase.name === "flushing" ||
    phase.name === "checking" ||
    phase.name === "exporting" ||
    phase.name === "oversized";
  const total = includeTrash
    ? notes.length + trashNotes.length
    : notes.length;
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

        {phase.name === "checking" && (
          <p role="status" className="mt-3 text-sm text-ink-text-muted">
            Checking note sizes…
          </p>
        )}

        {phase.name === "oversized" && (
          <OversizedWarning
            report={phase.report}
            firstButton={firstButton}
            buttonClass={{ primary, secondary }}
            onChoose={(proceed) => decide.current?.(proceed)}
          />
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

function OversizedWarning({
  report,
  firstButton,
  buttonClass,
  onChoose,
}: {
  report: ImportSizeReport;
  firstButton: RefObject<HTMLButtonElement | null>;
  buttonClass: { primary: string; secondary: string };
  onChoose: (proceed: boolean) => void;
}) {
  const { count, notes } = report;
  const limit = `${IMPORT_REQUEST_LIMIT_BYTES / 1024 / 1024} MB`;
  const listId = useId();
  return (
    <>
      <p className="mt-2 text-sm text-ink-text-muted">
        {count === 1
          ? "This note is too large to import back into Inkleaf."
          : `${count.toLocaleString()} notes are too large to import back into Inkleaf.`}{" "}
        An import sends each note with its title, tags and dates as JSON, up
        to {limit}. Escaping counts toward that limit, so each line break, tab
        or quote takes 2 bytes. The archive still includes{" "}
        {count === 1 ? "this note" : "these notes"} in full, so you can open{" "}
        {count === 1 ? "it" : "them"} in another app or split{" "}
        {count === 1 ? "it" : "them"} before importing.
      </p>
      <ul
        id={listId}
        aria-label="Notes too large to import"
        data-too-large
        className="mt-3 max-h-40 overflow-y-auto space-y-1 text-sm"
      >
        {notes.map((n) => (
          <li
            key={n.id}
            className="flex justify-between gap-3 text-ink-text-secondary"
          >
            <span className="truncate">{n.title || "Untitled"}</span>
            <span className="shrink-0 text-ink-text-muted">
              {(n.requestBytes / 1024 / 1024).toFixed(2)} MB as JSON,{" "}
              {formatBytes(n.requestBytes - IMPORT_REQUEST_LIMIT_BYTES)} over
            </span>
          </li>
        ))}
      </ul>
      {count > notes.length && (
        <p className="mt-1 text-xs text-ink-text-muted">
          And {plural(count - notes.length, "more note")}.
        </p>
      )}
      <div className="mt-5 flex justify-end gap-3">
        <button
          ref={firstButton}
          onClick={() => onChoose(false)}
          className={buttonClass.secondary}
        >
          Cancel
        </button>
        <button
          onClick={() => onChoose(true)}
          aria-describedby={listId}
          className={buttonClass.primary}
        >
          Export anyway
        </button>
      </div>
    </>
  );
}
