import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { X } from "lucide-react";
import { Button, IconButton, segment } from "../ui";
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
          setError(err.message || "Could not load version history.");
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
          err instanceof Error ? err.message : "Could not load this version.",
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
        err instanceof Error ? err.message : "Could not restore this version.",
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
      className="m-auto w-[calc(100vw-2rem)] max-w-5xl max-h-[90vh] overflow-hidden rounded-xl border border-ink-line bg-ink-bg p-0 text-ink-body shadow-float backdrop:bg-ink-scrim"
    >
      <div className="flex max-h-[90vh] flex-col">
        <header className="flex items-center gap-2 border-b border-ink-line py-3 pl-6 pr-4">
          <div className="min-w-0 flex-1">
            <h2 id="revision-history-title" className="text-lg font-semibold text-ink-text">
              Version history
            </h2>
            <p className="truncate text-xs text-ink-quiet">
              {note.title || "Untitled"}
            </p>
          </div>
          <IconButton label="Close history" disabled={working} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </header>
        {!loading && !error && items.length === 0 ? (
          <p className="p-6 text-sm">
            No earlier versions yet.
          </p>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[15rem_minmax(0,1fr)] md:grid-rows-1">
            <nav
              aria-label="Saved versions"
              className="max-h-[24vh] min-w-0 overflow-y-auto border-b border-ink-line p-2 md:max-h-none md:border-b-0 md:border-r"
            >
              {loading && items.length === 0 ? (
                <p className="px-2 py-1 text-sm text-ink-quiet">
                  Loading history…
                </p>
              ) : null}
              {items.map((item) => (
                <button
                  key={item.id}
                  disabled={working}
                  onClick={() => void choose(item)}
                  aria-pressed={selected?.id === item.id}
                  className={`mb-0.5 block w-full rounded-lg px-2 py-1 text-left ${selected?.id === item.id ? "bg-ink-selected" : "hover:bg-ink-raised"}`}
                >
                  <span className="block truncate text-row font-medium text-ink-text">
                    {item.title || "Untitled"}
                  </span>
                  <span className="block text-xs text-ink-quiet">
                    {stamp(item.updatedAt)}
                  </span>
                </button>
              ))}
            </nav>
            <section
              className="min-h-0 min-w-0 overflow-y-auto p-4 wrap-anywhere md:p-6"
              aria-live="polite"
            >
              {error && (
                <p
                  role="alert"
                  className="mb-4 text-sm text-ink-danger-text"
                >
                  {error}
                </p>
              )}
              {loading && (
                <p className="text-sm text-ink-quiet">Loading version…</p>
              )}
              {!selected && !loading && !error && items.length > 0 && (
                <p className="py-6 text-center text-sm text-ink-quiet">
                  Select a saved version to compare it with the current note.
                </p>
              )}
              {selected && version && (
                <>
                  <div className="mb-4 flex flex-wrap items-center gap-2">
                    <div
                      role="group"
                      aria-label="Version"
                      className="flex gap-0.5"
                    >
                      {(["saved", "current"] as const).map((v) => (
                        <button
                          key={v}
                          aria-pressed={showing === v}
                          onClick={() => setShowing(v)}
                          className={segment(showing === v)}
                        >
                          {v === "saved" ? "Saved version" : "Current version"}
                        </button>
                      ))}
                    </div>
                    {showing === "saved" && (
                      <span className="text-xs text-ink-quiet">{reason[selected.source]}</span>
                    )}
                  </div>
                  <h3 className="text-sm font-semibold text-ink-text">{version.title || "Untitled"}</h3>
                  <p className="text-xs text-ink-quiet">
                    Tags: {version.tags.length ? version.tags.join(", ") : "None"}
                  </p>
                  <pre className="mt-3 whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-relaxed">
                    {version.markdown || "(Empty note)"}
                  </pre>
                </>
              )}
            </section>
          </div>
        )}
        {selected && (
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-ink-line px-6 py-3">
            {confirmReplace && !changed && !draft ? (
              <div
                role="alertdialog"
                aria-label="Confirm replacement"
                className="flex w-full flex-wrap items-center justify-end gap-2"
              >
                <p className="mr-auto text-sm">
                  Replace the current note with this version? The current
                  version will stay in history.
                </p>
                <Button
                  ref={cancel}
                  disabled={working}
                  onClick={() => {
                    flushSync(() => setConfirmReplace(false));
                    replace.current?.focus();
                  }}
                >
                  Cancel
                </Button>
                <Button look="danger" disabled={working} onClick={() => void restore("replace")}>
                  Replace note
                </Button>
              </div>
            ) : (
              <>
                {(draft || changed) && (
                  <p className="mr-auto text-sm text-ink-quiet">
                    {draft
                      ? "The comparison shows the last saved note. Save or discard your draft before replacing it."
                      : "The note changed. Reopen history before replacing it."}
                  </p>
                )}
                <Button ref={replace} disabled={blocked} onClick={() => setConfirmReplace(true)}>
                  Replace current note
                </Button>
                <Button look="main" disabled={working} onClick={() => void restore("copy")}>
                  Restore as copy
                </Button>
              </>
            )}
          </footer>
        )}
      </div>
    </dialog>
  );
}
