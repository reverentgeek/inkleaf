import { memo, useEffect, useRef, useState } from "react";
import type { ImportMatchStatus } from "@inkleaf/library-archive";
import { normalizeTitle } from "@inkleaf/note-links";
import type { ImportCandidate, ImportChoice } from "../lib/libraryImport";

// An archive can hold 10,000 notes. Render a page at a time, as the Links
// panel does.
const LIST_PAGE = 100;

/** A list that shows a page at a time and says how much is left. */
export function PagedList<T>({
  items,
  name,
  className,
  children,
}: {
  items: T[];
  /** What the list holds, for screen readers. */
  name: string;
  className: string;
  /** Renders one `li`. */
  children: (item: T, index: number) => React.ReactElement;
}) {
  const [shown, setShown] = useState(LIST_PAGE);
  const list = useRef<HTMLUListElement>(null);
  const focusAt = useRef<number | null>(null);
  // Continue at the first new item. The button moves below the new page, or
  // disappears, which would drop keyboard focus.
  useEffect(() => {
    if (focusAt.current === null) return;
    const item = list.current?.children[focusAt.current] as HTMLElement | undefined;
    focusAt.current = null;
    (item?.querySelector<HTMLElement>("select") ?? item)?.focus();
  }, [shown]);
  const left = items.length - shown;
  return (
    <>
      <ul ref={list} aria-label={name} className={className}>
        {items.slice(0, shown).map(children)}
      </ul>
      {left > 0 && (
        <button
          className="mt-1 text-xs underline text-ink-text-tertiary"
          aria-label={`Show more (${left.toLocaleString()}): ${name}`}
          onClick={() => {
            focusAt.current = shown;
            setShown(shown + LIST_PAGE * 5);
          }}
        >
          Show more ({left.toLocaleString()})
        </button>
      )}
    </>
  );
}

/** A paged list that only informs. */
export function PlainList<T extends { id: string }>({
  items,
  name,
  className = "mt-1 max-h-32",
  children,
}: {
  items: T[];
  name: string;
  className?: string;
  children: (item: T) => React.ReactNode;
}) {
  return (
    <PagedList
      items={items}
      name={name}
      className={`${className} overflow-y-auto list-disc pl-5 text-xs text-ink-text-muted`}
    >
      {(item) => (
        <li key={item.id} tabIndex={-1}>
          {children(item)}
        </li>
      )}
    </PagedList>
  );
}

const OPTIONS: Record<ImportMatchStatus, Array<[ImportChoice, string]>> = {
  new: [
    ["import", "Import"],
    ["skip", "Skip"],
  ],
  divergent: [
    ["import", "Import as copy"],
    ["skip", "Skip"],
  ],
  exact: [
    ["reuse", "Reuse unchanged"],
    ["import", "Import as copy"],
    ["skip", "Skip"],
  ],
};

const modified = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export interface NoteLabel {
  /** The title, plus the detail when another archived note shares it. */
  name: string;
  /** Trash state, modification time and, if two notes still match, a short ID. */
  detail: string;
}

/** What to call each note, so that no two look or read the same. */
export function labelNotes(notes: ImportCandidate[]): Map<string, NoteLabel> {
  const titles = new Map<string, number>();
  const same = new Map<string, ImportCandidate[]>();
  const described = notes.map((note) => {
    const title = note.title.trim() || "Untitled";
    const detail =
      (note.deletedAt !== null ? "In Trash · " : "") + modified.format(new Date(note.updatedAt));
    const key = normalizeTitle(title);
    const group = `${key}\n${detail}`;
    titles.set(key, (titles.get(key) ?? 0) + 1);
    const members = same.get(group);
    if (members) members.push(note);
    else same.set(group, [note]);
    return { note, title, detail, key, group };
  });
  const suffix = new Map<string, number>();
  for (const [group, members] of same) {
    if (members.length < 2) continue;
    // The end of an ID differs most: its start is a creation time.
    let length = 6;
    while (new Set(members.map((n) => n.id.slice(-length))).size < members.length) length++;
    suffix.set(group, length);
  }
  return new Map(
    described.map(({ note, title, detail, key, group }) => {
      const length = suffix.get(group);
      const full = length ? `${detail} · ID ${note.id.slice(-length)}` : detail;
      return [note.id, { name: titles.get(key)! > 1 ? `${title}, ${full}` : title, detail: full }];
    }),
  );
}

// Memoized: one choice must not render every row again.
const ChoiceRow = memo(function ChoiceRow({
  note,
  label,
  status,
  choice,
  setChoice,
}: {
  note: ImportCandidate;
  label: NoteLabel;
  status: ImportMatchStatus;
  choice: ImportChoice | null;
  setChoice: (id: string, choice: ImportChoice) => void;
}) {
  const title = note.title.trim() || "Untitled";
  const detailId = `import-note-${note.id}`;
  return (
    <li className="flex items-center gap-3 text-ink-text-secondary">
      <span className="flex-1 truncate" title={title}>
        {title}
      </span>
      <span id={detailId} className="shrink-0 text-xs text-ink-text-muted">
        {label.detail}
      </span>
      <select
        aria-label={`Choice for ${label.name}`}
        aria-describedby={label.name === title ? detailId : undefined}
        className="shrink-0 rounded border border-ink-border-strong bg-ink-bg-secondary text-ink-text-secondary text-xs px-1 py-0.5"
        value={choice ?? ""}
        onChange={(e) => setChoice(note.id, e.target.value as ImportChoice)}
      >
        {choice === null && (
          <option value="" disabled>
            Choose…
          </option>
        )}
        {OPTIONS[status].map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </li>
  );
});

const BULK: Record<ImportMatchStatus, Array<[ImportChoice, string]>> = {
  new: [
    ["import", "Import all"],
    ["skip", "Skip all"],
  ],
  divergent: [
    ["import", "Import all as copies"],
    ["skip", "Skip all"],
  ],
  exact: [
    ["reuse", "Reuse all"],
    ["import", "Import all as copies"],
    ["skip", "Skip all"],
  ],
};

/** Every note of one category with its own choice, and choices for all. */
export function ChoiceList({
  notes,
  status,
  name,
  labels,
  choiceOf,
  setChoice,
  setAll,
}: {
  notes: ImportCandidate[];
  status: ImportMatchStatus;
  /** Such as "new notes". */
  name: string;
  labels: Map<string, NoteLabel>;
  choiceOf: (id: string) => ImportChoice | null;
  setChoice: (id: string, choice: ImportChoice) => void;
  setAll: (ids: string[], choice: ImportChoice) => void;
}) {
  return (
    <>
      <div className="mt-1 flex gap-2 text-xs">
        {BULK[status].map(([choice, label]) => (
          <button
            key={choice}
            className="underline text-ink-text-tertiary"
            aria-label={`${label} ${name}`}
            onClick={() => setAll(notes.map((n) => n.id), choice)}
          >
            {label}
          </button>
        ))}
      </div>
      <PagedList items={notes} name={name} className="mt-2 max-h-40 overflow-y-auto space-y-1 text-sm">
        {(note) => (
          <ChoiceRow
            key={note.id}
            note={note}
            label={labels.get(note.id)!}
            status={status}
            choice={choiceOf(note.id)}
            setChoice={setChoice}
          />
        )}
      </PagedList>
    </>
  );
}
