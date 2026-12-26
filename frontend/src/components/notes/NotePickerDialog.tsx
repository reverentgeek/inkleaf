import { useEffect, useId, useMemo, useRef, useState } from "react";
import { FileText, Plus, X } from "lucide-react";
import { normalizeTitle } from "@inkleaf/note-links";
import { useAppStore } from "../../stores/appStore";
import {
  activeNotes,
  bindToken,
  createAndLink,
  linkCandidates,
  targetInfo,
  trackLink,
} from "../../lib/noteLinks";
import type { TrackedLink } from "../../lib/trackedLink";
import type { LinkRequest } from "../../lib/linkTypes";
import type { Note } from "../../api/client";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

const problemText: Record<string, string> = {
  unbound: "This title isn’t linked to a note yet.",
  missing:
    "The linked note is missing. It may arrive with the next sync. Choose a note only if you want to point this link somewhere else.",
  trashed: "The linked note is in Trash.",
  malformed: "This note link is broken and can’t be followed.",
};

interface Props {
  request: LinkRequest;
  onClose: () => void;
  /** Selects the link in the editor. Absent while the editor is hidden. */
  onShow?: () => void;
}

// Chooses a note for one link token: bind an unbound title, repair a broken
// or missing link, or create a note and link it. Nothing changes until the
// author picks an option. A missing target is never replaced implicitly.
export default function NotePickerDialog({ request, onClose, onShow }: Props) {
  const { token, problem, dismissKey } = request;
  const notes = useAppStore((s) => s.notes);
  const drafts = useAppStore((s) => s.drafts);
  const trashedTitle = useAppStore((s) =>
    token.targetId ? targetInfo(s, token.targetId).title : null,
  );
  const leftUnresolved = useAppStore(
    (s) => !!dismissKey && s.dismissedLinks.includes(dismissKey),
  );
  const setLinkDismissed = useAppStore((s) => s.setLinkDismissed);
  const initial = token.label || trashedTitle || "";
  const [query, setQuery] = useState(initial);
  const [creating, setCreating] = useState(!!request.create);
  const [duplicates, setDuplicates] = useState<Note[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [useTitleLabel, setUseTitleLabel] = useState(false);
  const candidates = useMemo(
    () =>
      linkCandidates(
        query,
        activeNotes({ ...useAppStore.getState(), notes, drafts }).filter(
          // Redirecting to the same missing or trashed target changes nothing.
          (n) => n._id !== token.targetId,
        ),
        30,
      ),
    [query, notes, drafts, token.targetId],
  );
  // A unique exact match can be confirmed in one action. A missing target
  // always needs an explicit choice.
  const exact = candidates.filter(
    (c) => normalizeTitle(c.note.title) === normalizeTitle(query),
  );
  const preselect = problem !== "missing" && exact.length === 1 ? 0 : -1;
  const [active, setActive] = useState(preselect);
  useEffect(() => setActive(preselect), [preselect, query]);

  const listId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<Element | null>(
    typeof document !== "undefined" ? document.activeElement : null,
  );
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const previous = returnFocus.current;
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  // Escape closes the picker even when focus left it (for example when a
  // button it was on became disabled).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (dialogRef.current?.contains(document.activeElement)) return;
      e.preventDefault();
      if (!busyRef.current) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Follow this occurrence while the picker is open, so confirming can never
  // change another link that reads the same.
  const link = useRef<TrackedLink | null>(null);
  useEffect(() => {
    const tracked = trackLink(token);
    link.current = tracked;
    return () => tracked.stop();
  }, [token]);

  const choose = async (note: Note) => {
    const tracked = link.current;
    if (busyRef.current || checkingRef.current || !tracked) return;
    checkingRef.current = true;
    setNotice("Checking the link…");
    const label = useTitleLabel || !token.label ? note.title : token.label;
    await bindToken(token, tracked, note, label);
    // Bound, or a toast says why not. Closing the picker cancels the check.
    if (!tracked.stopped) onClose();
  };

  const create = async (allowDuplicate: boolean) => {
    const title = query.trim();
    if (!title || busy || checkingRef.current) return;
    setBusy(true);
    const outcome = await createAndLink(token, title, {
      label: useTitleLabel || !token.label ? title : token.label,
      allowDuplicate,
      chosen: link.current ?? undefined,
    });
    setBusy(false);
    if (outcome.status === "duplicates") {
      setDuplicates(outcome.matches);
      return;
    }
    if (outcome.status === "draft-saving") {
      setNotice("Your latest typing is still being saved. Try again in a moment.");
      inputRef.current?.focus();
      return;
    }
    // Created, or the reply was lost and the toast offers Retry.
    if (outcome.status === "created" || outcome.status === "uncertain") onClose();
    else inputRef.current?.focus();
  };
  const [notice, setNotice] = useState<string | null>(null);
  // While a note is being created the dialog stays open: closing it would
  // look like cancelling a request that may still commit.
  const dismiss = () => {
    if (!busyRef.current) onClose();
  };
  const checkingRef = useRef(false);
  const busyRef = useRef(false);
  busyRef.current = busy;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      dismiss();
      return;
    }
    if (e.key === "Tab" && dialogRef.current) {
      const items = [
        ...dialogRef.current.querySelectorAll<HTMLElement>(
          "button:not([disabled]), input:not([disabled])",
        ),
      ];
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(candidates.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(-1, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0 && candidates[active]) void choose(candidates[active].note);
    }
  };

  const heading =
    problem === "unbound" || !problem ? `Link “${token.label}”` : "Repair link";
  const titleDiffers =
    token.label &&
    active >= 0 &&
    candidates[active] &&
    candidates[active].title !== token.label;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh]">
      <div className="fixed inset-0 bg-black/50" onClick={dismiss} aria-hidden />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        aria-busy={busy}
        onKeyDown={onKeyDown}
        className="relative w-full max-w-lg mx-4 rounded-xl border border-ink-border-strong bg-ink-bg-primary shadow-2xl"
      >
        <div className="flex items-start gap-2 px-4 pt-4">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-ink-text-primary">{heading}</h3>
            {problem && (
              <p className="mt-1 text-xs text-ink-text-muted">
                {problem === "trashed" && trashedTitle
                  ? `“${trashedTitle}” is in Trash. Restore it, or choose another note.`
                  : problemText[problem]}
              </p>
            )}
            {token.kind === "malformed" && (
              <code className="mt-2 block truncate rounded bg-ink-bg-secondary px-2 py-1 text-[11px] text-ink-text-tertiary">
                {token.literal}
              </code>
            )}
            {(onShow || problem === "trashed") && (
              <div className="mt-2 flex gap-4 text-xs text-ink-accent-light">
                {problem === "trashed" && token.targetId && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      const state = useAppStore.getState();
                      state.setSidebarView("trash");
                      state.setActiveNoteId(token.targetId);
                    }}
                    className="rounded hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60"
                  >
                    Open in Trash
                  </button>
                )}
                {onShow && (
                  <button
                    disabled={busy}
                    onClick={onShow}
                    className="rounded hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60"
                  >
                    Show in note
                  </button>
                )}
              </div>
            )}
          </div>
          <button
            onClick={dismiss}
            disabled={busy}
            aria-label="Cancel"
            className="rounded p-1 text-ink-text-faint hover:bg-ink-bg-secondary outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60"
          >
            <X size={14} />
          </button>
        </div>

        {duplicates ? (
          <div className="px-4 py-4 text-sm text-ink-text-secondary" role="alert">
            <p>
              {duplicates.length === 1
                ? "A note with this title already exists."
                : `${duplicates.length} notes with this title already exist.`}{" "}
              Link to one of them, or create another note?
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {duplicates.map((note) => (
                <button
                  key={note._id}
                  onClick={() => void choose(note)}
                  className="rounded border border-ink-border px-2 py-1 text-xs hover:bg-ink-bg-secondary"
                >
                  Link “{note.title || "Untitled"}” ({dateFormat.format(new Date(note.updatedAt))})
                </button>
              ))}
              <button
                onClick={() => void create(true)}
                disabled={busy}
                className="rounded bg-ink-accent px-2 py-1 text-xs text-white hover:bg-ink-accent-hover"
              >
                Create another
              </button>
              <button
                onClick={() => setDuplicates(null)}
                className="rounded px-2 py-1 text-xs text-ink-text-muted hover:bg-ink-bg-secondary"
              >
                Back
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="px-4 pt-3">
              <input
                ref={inputRef}
                role="combobox"
                aria-label={creating ? "New note title" : "Find a note"}
                aria-expanded={!creating}
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={
                  !creating && active >= 0 ? `${listId}-${active}` : undefined
                }
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={creating ? (e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void create(false);
                  }
                } : onInputKeyDown}
                placeholder={creating ? "Title of the new note" : "Search note titles"}
                className="w-full rounded-lg border border-ink-border bg-ink-bg-secondary px-3 py-2 text-sm text-ink-text-primary outline-none focus:border-ink-accent"
              />
            </div>
            {notice && (
              <p role="status" className="px-4 pt-2 text-xs text-ink-text-muted">
                {notice}
              </p>
            )}
            {busy && (
              <p role="status" className="px-4 pt-2 text-xs text-ink-text-muted">
                Creating “{query.trim()}”…
              </p>
            )}
            {!creating && (
              <ul
                id={listId}
                role="listbox"
                aria-label="Notes"
                className="mx-2 mt-2 max-h-72 overflow-y-auto"
              >
                {candidates.length === 0 && (
                  <li className="px-2 py-3 text-xs text-ink-text-faint">
                    No notes with a matching title.
                  </li>
                )}
                {candidates.map((c, i) => (
                  <li
                    key={c.note._id}
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={i === active}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => setActive(i)}
                    onClick={() => void choose(c.note)}
                    className={`cursor-pointer rounded-lg px-2 py-1.5 ${
                      i === active ? "bg-ink-bg-secondary" : ""
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <FileText size={12} className="shrink-0 text-ink-text-faint" />
                      <span className="truncate text-sm text-ink-text-secondary">
                        {c.title}
                      </span>
                      <span className="ml-auto shrink-0 text-[11px] text-ink-text-faint">
                        {dateFormat.format(new Date(c.note.updatedAt))}
                      </span>
                    </div>
                    {(c.duplicate || c.note.tags.length > 0) && (
                      <div className="ml-5 truncate text-[11px] text-ink-text-muted">
                        {[c.duplicate ? c.excerpt || "Empty note" : "", c.note.tags.join(", ")]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {token.label && (
              <label className="flex items-center gap-2 px-4 pt-2 text-xs text-ink-text-muted">
                <input
                  type="checkbox"
                  checked={useTitleLabel}
                  onChange={(e) => setUseTitleLabel(e.target.checked)}
                />
                {titleDiffers
                  ? `Change the link text to “${candidates[active].title}”`
                  : "Use the note’s title as the link text"}
              </label>
            )}
            <div className="flex flex-wrap items-center gap-2 px-4 py-3">
              {creating ? (
                <>
                  <button
                    onClick={() => void create(false)}
                    disabled={busy || !query.trim()}
                    className="flex items-center gap-1 rounded bg-ink-accent px-3 py-1.5 text-xs text-white hover:bg-ink-accent-hover disabled:opacity-50"
                  >
                    <Plus size={12} />
                    {busy ? "Creating…" : "Create and link"}
                  </button>
                  <button
                    onClick={() => setCreating(false)}
                    className="rounded px-2 py-1.5 text-xs text-ink-text-muted hover:bg-ink-bg-secondary"
                  >
                    Choose existing
                  </button>
                </>
              ) : (
                <>
                  <button
                    onClick={() => active >= 0 && candidates[active] && void choose(candidates[active].note)}
                    disabled={active < 0}
                    className="rounded bg-ink-accent px-3 py-1.5 text-xs text-white hover:bg-ink-accent-hover disabled:opacity-50"
                  >
                    Link selected note
                  </button>
                  <button
                    onClick={() => {
                      setCreating(true);
                      inputRef.current?.focus();
                      inputRef.current?.select();
                    }}
                    className="flex items-center gap-1 rounded px-2 py-1.5 text-xs text-ink-text-secondary hover:bg-ink-bg-secondary"
                  >
                    <Plus size={12} />
                    Create and link…
                  </button>
                </>
              )}
              {dismissKey && (
                <button
                  onClick={() => {
                    setLinkDismissed(dismissKey, !leftUnresolved);
                    onClose();
                  }}
                  disabled={busy}
                  className="ml-auto rounded px-2 py-1.5 text-xs text-ink-text-muted hover:bg-ink-bg-secondary disabled:opacity-50"
                >
                  {leftUnresolved ? "Mark as needing attention" : "Leave unresolved"}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
