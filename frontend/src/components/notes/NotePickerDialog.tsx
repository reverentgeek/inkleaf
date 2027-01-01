import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { IconButton, TextButton, field, keepTabInside } from "../ui";
import { normalizeTitle } from "@inkleaf/note-links";
import { useAppStore } from "../../stores/appStore";
import {
  activeNotes,
  bindToken,
  candidateDetail,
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
  missing: "The linked note is missing. It may arrive with the next sync.",
  malformed: "This note link is broken and can’t be followed.",
};

const takenText = (count: number) =>
  count === 1
    ? "A note with this title already exists."
    : `${count} notes with this title already exist.`;

interface Props {
  request: LinkRequest;
  onClose: () => void;
  /** Selects the link in the editor. Absent while the editor is hidden. */
  onShow?: () => void;
}

// Rows that aren't a note to link. Note IDs are hex, so they can't collide.
const TRASHED = "trashed";
const CREATE = "create";

// Chooses a note for one link token: bind an unbound title, repair a broken
// or missing link, or create a note and link it. Every choice is a row in one
// list. Nothing changes until the author picks one. A missing target is never
// replaced implicitly.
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
  // A title the author was told is taken, when the list doesn't show it.
  const [taken, setTaken] = useState<string | null>(null);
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
  const title = query.trim();
  const exact = candidates.filter(
    (c) => normalizeTitle(c.note.title) === normalizeTitle(query),
  );
  // The row says "another", so choosing it confirms a second note.
  const another = exact.length > 0 || (!!title && taken === title);
  const rows = [
    ...(problem === "trashed" && token.targetId ? [TRASHED] : []),
    ...candidates.map((c) => c.note._id),
    ...(title ? [CREATE] : []),
  ];
  // A unique exact match can be confirmed in one action, and so can creating
  // the note an unlinked title names. Text typed to search marks "Create" only
  // when nothing matches it. A missing target always needs an explicit choice,
  // and so does a title the author asked to create that turned out to exist.
  let preselect: string | null = null;
  if (problem !== "missing" && !(request.create && exact.length)) {
    if (exact.length === 1) preselect = exact[0].note._id;
    else if (
      problem === "unbound" &&
      title &&
      !exact.length &&
      (query === initial || !candidates.length)
    )
      preselect = CREATE;
  }
  // By row and not by position, so a sync can't move the mark to another note.
  // A mark counts only for the text it was made for: Return pressed right after
  // typing must not act on a row from before.
  const [mark, setMark] = useState({ row: preselect, query, preselect });
  const marked = mark.query === query && mark.preselect === preselect ? mark.row : preselect;
  const setMarked = (row: string | null) => setMark({ row, query, preselect });
  const active = marked === null ? -1 : rows.indexOf(marked);

  const listId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // Keep the marked row in view, above the row that stays at the bottom.
  const byKey = useRef(false);
  useEffect(() => {
    const list = listRef.current;
    if (!byKey.current || !list) return;
    byKey.current = false;
    const item = list.children[active] as HTMLElement | undefined;
    if (!item || marked === CREATE) return;
    const below = title ? (list.lastElementChild as HTMLElement).offsetHeight : 0;
    const box = list.getBoundingClientRect();
    const at = item.getBoundingClientRect();
    if (at.top < box.top) list.scrollTop -= box.top - at.top;
    else if (at.bottom > box.bottom - below) list.scrollTop += at.bottom - box.bottom + below;
  }, [active, marked, title]);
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

  const create = async () => {
    if (!title || busyRef.current || checkingRef.current) return;
    setBusy(true);
    const outcome = await createAndLink(token, title, {
      label: useTitleLabel || !token.label ? title : token.label,
      allowDuplicate: another,
      chosen: link.current ?? undefined,
    });
    setBusy(false);
    if (outcome.status === "duplicates") {
      setTaken(title);
      setNotice(takenText(outcome.matches.length));
      inputRef.current?.focus();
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
  const [notice, setNotice] = useState<string | null>(
    request.create && exact.length ? takenText(exact.length) : null,
  );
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
    keepTabInside(e, dialogRef.current);
  };

  const pick = (row: string) => {
    if (busyRef.current) return;
    if (row === CREATE) void create();
    else if (row === TRASHED) {
      const state = useAppStore.getState();
      state.setSidebarView("trash");
      state.setActiveNoteId(token.targetId);
    } else {
      const note = candidates.find((c) => c.note._id === row)?.note;
      if (note) void choose(note);
    }
  };

  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      byKey.current = true;
      setMarked(rows[Math.min(rows.length - 1, active + 1)] ?? null);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      byKey.current = true;
      setMarked(rows[active - 1] ?? null);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0) pick(rows[active]);
    }
  };

  const heading =
    problem === "unbound" || !problem ? `Link “${token.label}”` : "Repair link";
  // Only worth offering when a row would change the text.
  const titleDiffers =
    !!token.label &&
    ((!!title && title !== token.label) || candidates.some((c) => c.title !== token.label));

  const row = (key: string) => ({
    id: `${listId}-${key}`,
    role: "option",
    "aria-selected": key === marked,
    "aria-disabled": busy || undefined,
    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
    onMouseMove: () => setMarked(key),
    onClick: () => pick(key),
  });
  const look = (key: string) =>
    `rounded-lg px-2 py-1 ${busy ? "opacity-50" : "cursor-pointer"} ${
      key === marked ? "bg-ink-selected" : ""
    }`;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh]">
      <div className="fixed inset-0 bg-ink-scrim" onClick={dismiss} aria-hidden />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        aria-busy={busy}
        onKeyDown={onKeyDown}
        className="relative w-full max-w-md mx-4 rounded-xl border border-ink-line bg-ink-bg shadow-float"
      >
        <div className="flex items-start gap-2 px-4 pt-4">
          <div className="min-w-0 flex-1">
            <h3 className="text-lg font-semibold text-ink-text">{heading}</h3>
            {problem && problemText[problem] && (
              <p className="mt-1 text-xs text-ink-body">{problemText[problem]}</p>
            )}
          </div>
          <IconButton small onClick={dismiss} disabled={busy} label="Cancel">
            <X size={14} />
          </IconButton>
        </div>

        {token.kind === "malformed" && (
          <code className="mx-4 mt-2 block truncate rounded-sm bg-ink-raised px-2 py-1 text-xs">
            {token.literal}
          </code>
        )}
        <div className="px-4 pt-3">
          <input
            ref={inputRef}
            role="combobox"
            aria-label="Find a note"
            aria-expanded
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? `${listId}-${marked}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!checkingRef.current) setNotice(null);
            }}
            onKeyDown={onInputKeyDown}
            placeholder="Title of a note"
            className={`${field} w-full`}
          />
        </div>
        {(busy || notice) && (
          <p role="status" className="px-4 pt-2 text-xs text-ink-quiet">
            {busy ? `Creating “${title}”…` : notice}
          </p>
        )}
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Notes"
          className="mx-2 mt-2 max-h-72 overflow-y-auto"
        >
          {rows[0] === TRASHED && (
            <li {...row(TRASHED)} className={look(TRASHED)}>
              <div className="truncate text-row font-medium text-ink-text">
                {trashedTitle || "Untitled"}
              </div>
              <div className="text-xs text-ink-quiet">In Trash. Open it to restore.</div>
            </li>
          )}
          {candidates.map((c) => (
            <li key={c.note._id} {...row(c.note._id)} className={look(c.note._id)}>
              <div className="flex items-center gap-2">
                <span className="truncate text-row font-medium text-ink-text">{c.title}</span>
                <span className="ml-auto shrink-0 text-xs text-ink-quiet">
                  {dateFormat.format(new Date(c.note.updatedAt))}
                </span>
              </div>
              <div className="truncate text-xs text-ink-quiet empty:hidden">{candidateDetail(c)}</div>
            </li>
          ))}
          {title && (
            // Stays in view below a long list.
            <li {...row(CREATE)} className="sticky bottom-0 bg-ink-bg">
              <div className={`flex items-center gap-2 text-row font-medium text-ink-text ${look(CREATE)}`}>
                <Plus size={14} className="shrink-0 text-ink-quiet" />
                <span className="truncate">
                  {another ? "Create another" : "Create"} “{title}”
                </span>
              </div>
            </li>
          )}
        </ul>
        {titleDiffers && (
          <label className="flex min-h-6 items-center gap-2 px-4 pt-2 text-xs">
            <input
              type="checkbox"
              checked={useTitleLabel}
              onChange={(e) => setUseTitleLabel(e.target.checked)}
            />
            Use the note’s title as the link text
          </label>
        )}
        <div className="flex flex-wrap justify-between gap-2 px-3 pb-3 pt-2">
          {onShow && (
            <TextButton quiet disabled={busy} onClick={onShow}>
              Show in note
            </TextButton>
          )}
          {dismissKey && (
            <TextButton
              quiet
              className="ml-auto"
              disabled={busy}
              onClick={() => {
                setLinkDismissed(dismissKey, !leftUnresolved);
                onClose();
              }}
            >
              {leftUnresolved ? "Mark as needing attention" : "Leave unresolved"}
            </TextButton>
          )}
        </div>
      </div>
    </div>
  );
}
