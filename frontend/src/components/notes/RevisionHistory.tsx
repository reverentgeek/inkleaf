import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Clock3, RotateCcw, X } from "lucide-react";
import {
  api,
  type Note,
  type NoteRevision,
  type NoteRevisionSummary,
} from "../../api/client";
import type { NoteDraft } from "../../lib/drafts";

interface Props {
  note: Note;
  draft?: NoteDraft;
  onClose: () => void;
  onCopy: (note: Note) => void;
  onReplace: (note: Note, expectedUpdatedAt: string) => void;
}

const reason = {
  edit: "Before editing",
  sync: "Before sync",
  restore: "Before replacement",
};
const stamp = (value: string) => new Date(value).toLocaleString();

export default function RevisionHistory({
  note,
  draft,
  onClose,
  onCopy,
  onReplace,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef(0);
  const cancel = useRef<HTMLButtonElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  const viewed = useRef(note.updatedAt);
  const [items, setItems] = useState<NoteRevisionSummary[]>([]);
  const [selected, setSelected] = useState<NoteRevision | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [showing, setShowing] = useState<"saved" | "current">("saved");
  const [working, setWorking] = useState(false);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    const id = ++request.current;
    viewed.current = note.updatedAt;
    setItems([]);
    setSelected(null);
    setError("");
    setConfirmReplace(false);
    setLoading(true);
    api.notes
      .revisions(note._id)
      .then((result) => {
        if (request.current === id) setItems(result);
      })
      .catch((err: Error) => {
        if (request.current === id)
          setError(err.message || "Could not load revision history.");
      })
      .finally(() => {
        if (request.current === id) setLoading(false);
      });
    return () => {
      request.current++;
    };
  }, [note._id]);

  useEffect(() => {
    if (confirmReplace) cancel.current?.focus();
  }, [confirmReplace]);

  const choose = async (item: NoteRevisionSummary) => {
    const id = ++request.current;
    setSelected(null);
    setShowing("saved");
    setError("");
    setLoading(true);
    setConfirmReplace(false);
    try {
      const result = await api.notes.revision(note._id, item.id);
      if (request.current === id) setSelected(result);
    } catch (err) {
      if (request.current === id)
        setError(
          err instanceof Error ? err.message : "Could not load this revision.",
        );
    } finally {
      if (request.current === id) setLoading(false);
    }
  };

  const restore = async (mode: "copy" | "replace") => {
    if (
      !selected ||
      working ||
      (mode === "replace" && (draft || note.updatedAt !== viewed.current))
    )
      return;
    setWorking(true);
    setError("");
    try {
      const restored = await api.notes.restoreRevision(
        note._id,
        selected.id,
        mode,
        mode === "replace" ? viewed.current : undefined,
      );
      if (mode === "copy") onCopy(restored);
      else onReplace(restored, viewed.current);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not restore this revision.",
      );
      setConfirmReplace(false);
    } finally {
      setWorking(false);
    }
  };

  const changed = note.updatedAt !== viewed.current;
  const version = showing === "saved" ? selected : note;
  const blocked = !!draft || working || changed;
  return (
    <dialog
      ref={dialog}
      onKeyDown={(e) => e.stopPropagation()}
      aria-labelledby="revision-history-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!working) onClose();
      }}
      onClick={(e) => {
        if (!working && e.target === dialog.current) onClose();
      }}
      className="m-auto w-[calc(100vw-2rem)] max-w-5xl max-h-[90vh] overflow-hidden rounded-xl border border-ink-border bg-ink-bg-primary p-0 text-ink-text-primary shadow-2xl backdrop:bg-black/60"
    >
      <div className="flex max-h-[90vh] flex-col">
        <header className="flex items-center gap-3 border-b border-ink-border px-5 py-4">
          <Clock3 size={18} className="text-ink-accent-light" />
          <div className="min-w-0 flex-1">
            <h2 id="revision-history-title" className="font-semibold">
              Revision history
            </h2>
            <p className="truncate text-xs text-ink-text-muted">
              {note.title || "Untitled"}
            </p>
          </div>
          <button
            aria-label="Close history"
            disabled={working}
            onClick={onClose}
            className="rounded p-2 text-ink-text-muted hover:bg-ink-bg-secondary"
          >
            <X size={17} />
          </button>
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[15rem_minmax(0,1fr)] md:grid-rows-1">
          <nav
            aria-label="Saved revisions"
            className="max-h-[24vh] min-w-0 overflow-y-auto border-b border-ink-border p-2 md:max-h-none md:border-b-0 md:border-r"
          >
            {loading && items.length === 0 ? (
              <p className="p-3 text-sm text-ink-text-muted">
                Loading history…
              </p>
            ) : null}
            {!loading && !error && items.length === 0 ? (
              <p className="p-3 text-sm text-ink-text-muted">
                No earlier revisions yet.
              </p>
            ) : null}
            {items.map((item) => (
              <button
                key={item.id}
                disabled={working}
                onClick={() => void choose(item)}
                aria-pressed={selected?.id === item.id}
                className={`mb-1 block w-full rounded-lg px-3 py-2 text-left hover:bg-ink-bg-secondary ${selected?.id === item.id ? "bg-ink-bg-secondary" : ""}`}
              >
                <span className="block truncate text-sm font-medium">
                  {item.title || "Untitled"}
                </span>
                <span className="block text-xs text-ink-text-muted">
                  {stamp(item.updatedAt)}
                </span>
              </button>
            ))}
          </nav>
          <section
            className="min-h-0 min-w-0 overflow-y-auto p-4 wrap-anywhere md:p-5"
            aria-live="polite"
          >
            {error && (
              <p
                role="alert"
                className="mb-3 rounded-lg bg-ink-danger/10 p-3 text-sm text-ink-danger-light"
              >
                {error}
              </p>
            )}
            {loading && (
              <p className="text-sm text-ink-text-muted">Loading revision…</p>
            )}
            {!selected && !loading && !error && items.length > 0 && (
              <p className="py-8 text-center text-sm text-ink-text-muted">
                Select a saved revision to compare it with the current note.
              </p>
            )}
            {selected && version && (
              <>
                <div className="mb-4 flex flex-wrap items-center gap-3">
                  <div
                    role="group"
                    aria-label="Version"
                    className="flex rounded-lg bg-ink-bg-secondary/50 p-0.5"
                  >
                    {(["saved", "current"] as const).map((v) => (
                      <button
                        key={v}
                        aria-pressed={showing === v}
                        onClick={() => setShowing(v)}
                        className={`rounded-md px-2.5 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60 ${
                          showing === v
                            ? "bg-ink-bg-elevated text-ink-text-secondary"
                            : "text-ink-text-muted hover:text-ink-text-tertiary"
                        }`}
                      >
                        {v === "saved" ? "Saved version" : "Current version"}
                      </button>
                    ))}
                  </div>
                  {showing === "saved" && (
                    <span className="text-xs text-ink-text-muted">{reason[selected.source]}</span>
                  )}
                </div>
                <h3 className="text-sm font-semibold">{version.title || "Untitled"}</h3>
                <p className="mb-3 text-xs text-ink-text-muted">
                  Tags: {version.tags.length ? version.tags.join(", ") : "None"}
                </p>
                <pre className="whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-relaxed">
                  {version.markdown || "(Empty note)"}
                </pre>
              </>
            )}
          </section>
        </div>
        {selected && (
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-ink-border px-5 py-3">
            {confirmReplace && !changed && !draft ? (
              <div
                role="alertdialog"
                aria-label="Confirm replacement"
                className="flex w-full flex-wrap items-center justify-end gap-2"
              >
                <p className="mr-auto text-sm">
                  Replace the current note with this revision? The current
                  version will stay in history.
                </p>
                <button
                  ref={cancel}
                  disabled={working}
                  onClick={() => {
                    flushSync(() => setConfirmReplace(false));
                    replace.current?.focus();
                  }}
                  className="rounded px-3 py-2 text-sm hover:bg-ink-bg-secondary"
                >
                  Cancel
                </button>
                <button
                  disabled={working}
                  onClick={() => void restore("replace")}
                  className="rounded-lg bg-ink-danger px-3 py-2 text-sm text-white"
                >
                  Replace note
                </button>
              </div>
            ) : (
              <>
                {(draft || changed) && (
                  <p className="mr-auto text-sm text-ink-text-muted">
                    {draft
                      ? "The comparison shows the last saved note. Save or discard your draft before replacing it."
                      : "The note changed. Reopen history before replacing it."}
                  </p>
                )}
                <button
                  ref={replace}
                  disabled={blocked}
                  onClick={() => setConfirmReplace(true)}
                  className="rounded-lg px-3 py-2 text-sm hover:bg-ink-bg-secondary disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Replace current note
                </button>
                <button
                  disabled={working}
                  onClick={() => void restore("copy")}
                  className="flex items-center gap-1.5 rounded-lg bg-ink-accent px-3 py-2 text-sm font-medium text-ink-bg-primary hover:bg-ink-accent-hover disabled:opacity-50"
                >
                  <RotateCcw size={14} />
                  Restore as copy
                </button>
              </>
            )}
          </footer>
        )}
      </div>
    </dialog>
  );
}
