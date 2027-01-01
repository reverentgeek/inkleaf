import { memo, useEffect, useId, useRef, useState } from "react";
import type { ImportMatchStatus } from "@inkleaf/library-archive";
import { normalizeTitle } from "@inkleaf/note-links";
import type { ImportCandidate, ImportChoice } from "../lib/libraryImport";
import { ChevronDown, ChevronRight } from "lucide-react";
import { TextButton } from "./ui";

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
        <TextButton
          className="mt-1"
          aria-label={`Show more (${left.toLocaleString()}): ${name}`}
          onClick={() => {
            focusAt.current = shown;
            setShown(shown + LIST_PAGE * 5);
          }}
        >
          Show more ({left.toLocaleString()})
        </TextButton>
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
      className={`${className} overflow-y-auto list-disc pl-4 text-xs text-ink-quiet`}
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
    ["reuse", "Reuse"],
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
      (note.deletedAt !== null ? "In Trash, " : "") + modified.format(new Date(note.updatedAt));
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
      const full = length ? `${detail}, ID ${note.id.slice(-length)}` : detail;
      return [note.id, { name: titles.get(key)! > 1 ? `${title}, ${full}` : title, detail: full }];
    }),
  );
}

/** Every choice has the same width, and stands out until it's made. */
const select = (needed: boolean) =>
  `h-6 w-32 shrink-0 rounded-sm border bg-ink-bg px-1 text-xs text-ink-text ${
    needed ? "border-ink-warning-text" : "border-ink-edge"
  }`;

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
    <li className="flex items-center gap-3">
      <span className="min-w-0 flex-1 truncate" title={title}>
        {title}
      </span>
      <span id={detailId} className="shrink-0 text-xs text-ink-quiet">
        {label.detail}
      </span>
      <select
        aria-label={`Choice for ${label.name}`}
        aria-describedby={label.name === title ? detailId : undefined}
        className={select(choice === null)}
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

/** A line that opens, with an optional control at its end. */
export function Group({
  title,
  detail,
  open,
  onToggle,
  control,
  children,
  ...data
}: Omit<React.ComponentProps<"section">, "title" | "onToggle"> & {
  title: string;
  detail?: string;
  open: boolean;
  onToggle: () => void;
  control?: React.ReactElement;
}) {
  const bodyId = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section {...data} aria-label={title} className="mt-2">
      <div className="flex min-h-8 items-center gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
          className="flex min-h-6 min-w-0 flex-1 flex-wrap items-center gap-x-2 rounded-sm text-left text-sm"
        >
          <Chevron size={14} className="shrink-0 text-ink-quiet" />
          <span className="font-semibold text-ink-text">{title}</span>
          {detail && <span className="text-xs text-ink-quiet">{detail}</span>}
        </button>
        {control}
      </div>
      <div id={bodyId} hidden={!open} className="ml-6">
        {children}
      </div>
    </section>
  );
}

/** One kind of note: one choice for all of them, and one for each inside. */
export function ChoiceGroup({
  notes,
  status,
  name,
  title,
  note,
  startOpen = false,
  labels,
  choiceOf,
  setChoice,
  setAll,
  ...data
}: Omit<React.ComponentProps<"section">, "title"> & {
  notes: ImportCandidate[];
  status: ImportMatchStatus;
  /** Such as "new notes". */
  name: string;
  title: string;
  /** What to know before choosing. */
  note?: string;
  startOpen?: boolean;
  labels: Map<string, NoteLabel>;
  choiceOf: (id: string) => ImportChoice | null;
  setChoice: (id: string, choice: ImportChoice) => void;
  setAll: (ids: string[], choice: ImportChoice) => void;
}) {
  const [open, setOpen] = useState(startOpen);
  const tally = new Map<ImportChoice | null, number>();
  for (const n of notes) {
    const choice = choiceOf(n.id);
    tally.set(choice, (tally.get(choice) ?? 0) + 1);
  }
  const needed = tally.has(null);
  const shared = tally.size === 1 ? [...tally.keys()][0] : undefined;
  const count = (choice: ImportChoice | null, what: string) =>
    tally.has(choice) ? [`${tally.get(choice)!.toLocaleString()} ${what}`] : [];
  // One shared choice already says it all.
  const detail =
    tally.size > 1
      ? [
          ...count(null, "to choose"),
          ...count("reuse", "to reuse"),
          ...count("import", status === "new" ? "to import" : "to copy"),
          ...count("skip", "left out"),
        ].join(", ")
      : undefined;
  return (
    <Group
      {...data}
      title={title}
      detail={detail}
      open={open}
      onToggle={() => setOpen(!open)}
      control={
        <select
          aria-label={`Choice for all ${name}`}
          className={select(needed)}
          value={shared ?? ""}
          onChange={(e) => setAll(notes.map((n) => n.id), e.target.value as ImportChoice)}
        >
          {!shared && (
            <option value="" disabled>
              {needed ? "Choose…" : "Mixed"}
            </option>
          )}
          {OPTIONS[status].map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      }
    >
      {note && <p className="text-xs text-ink-quiet">{note}</p>}
      <PagedList items={notes} name={name} className="mt-1 max-h-40 space-y-1 overflow-y-auto text-sm">
        {(n) => (
          <ChoiceRow
            key={n.id}
            note={n}
            label={labels.get(n.id)!}
            status={status}
            choice={choiceOf(n.id)}
            setChoice={setChoice}
          />
        )}
      </PagedList>
    </Group>
  );
}
