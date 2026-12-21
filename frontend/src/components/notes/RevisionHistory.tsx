import { useEffect, useRef, useState } from "react";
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
  const viewed = useRef(note.updatedAt);
  const [items, setItems] = useState<NoteRevisionSummary[]>([]);
  const [selected, setSelected] = useState<NoteRevision | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [confirmReplace, setConfirmReplace] = useState(false);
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
    if (confirmReplace) {
      cancel.current?.focus();
      cancel.current?.scrollIntoView({ block: "nearest" });
    }
  }, [confirmReplace]);

  const choose = async (item: NoteRevisionSummary) => {
    const id = ++request.current;
    setSelected(null);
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
      className="m-auto w-[calc(100vw-2rem)] max-w-5xl max-h-[90vh] rounded-xl border border-ink-border bg-ink-bg-primary p-0 text-ink-text-primary shadow-2xl backdrop:bg-black/60"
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
            {selected && (
              <>
                <div className="mb-4">
                  <p className="text-sm font-medium">
                    {reason[selected.source]} · {stamp(selected.updatedAt)}
                  </p>
                </div>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-text-muted">
                  Markdown comparison
                </h3>
                <div className="grid gap-3 lg:grid-cols-2">
                  <article className="min-w-0 rounded-lg border border-ink-border bg-ink-bg-secondary/40 p-3">
                    <h4 className="mb-2 text-xs font-semibold text-ink-text-muted">
                      Saved version · {selected.title || "Untitled"}
                    </h4>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-relaxed">
                      {selected.markdown || "(Empty note)"}
                    </pre>
                    <p className="mt-2 text-xs text-ink-text-muted">
                      Tags:{" "}
                      {selected.tags.length ? selected.tags.join(", ") : "None"}
                    </p>
                  </article>
                  <article className="min-w-0 rounded-lg border border-ink-border bg-ink-bg-secondary/40 p-3">
                    <h4 className="mb-2 text-xs font-semibold text-ink-text-muted">
                      Current version · {note.title || "Untitled"}
                    </h4>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-relaxed">
                      {note.markdown || "(Empty note)"}
                    </pre>
                    <p className="mt-2 text-xs text-ink-text-muted">
                      Tags: {note.tags.length ? note.tags.join(", ") : "None"}
                    </p>
                  </article>
                </div>
                <div className="mt-5 flex flex-wrap justify-end gap-2 border-t border-ink-border pt-4">
                  {draft && (
                    <p className="w-full text-sm text-ink-text-muted">
                      The comparison shows the last saved note. Save or discard
                      your draft before replacing it.
                    </p>
                  )}
                  {!draft && changed && (
                    <p className="w-full text-sm text-ink-text-muted">
                      The note changed. Reopen history before replacing it.
                    </p>
                  )}
                  <button
                    disabled={blocked}
                    onClick={() => setConfirmReplace(true)}
                    title={
                      draft
                        ? "Save or discard the unsaved draft first"
                        : undefined
                    }
                    className="rounded-lg border border-ink-border-strong px-3 py-2 text-sm hover:bg-ink-bg-secondary disabled:cursor-not-allowed disabled:opacity-40"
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
                </div>
                {confirmReplace && !changed && !draft && (
                  <div
                    role="alertdialog"
                    aria-label="Confirm replacement"
                    className="mt-3 rounded-lg border border-ink-danger/50 bg-ink-danger/10 p-3"
                  >
                    <p className="text-sm">
                      Replace the current note with this revision? The current
                      version will stay in history.
                    </p>
                    <div className="mt-3 flex justify-end gap-2">
                      <button
                        ref={cancel}
                        disabled={working}
                        onClick={() => setConfirmReplace(false)}
                        className="rounded px-3 py-1.5 text-sm hover:bg-ink-bg-secondary"
                      >
                        Cancel
                      </button>
                      <button
                        disabled={working}
                        onClick={() => void restore("replace")}
                        className="rounded bg-ink-danger px-3 py-1.5 text-sm text-white"
                      >
                        Replace note
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </dialog>
  );
}
