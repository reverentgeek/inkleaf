import { useRef } from "react";
import NoteCard from "./NoteCard";
import type { Note } from "../../api/client";
import { TextButton } from "../ui";

interface NoteListProps {
  notes: Note[];
  activeNoteId: string | null;
  activeTag?: string | null;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onClearFilter?: () => void;
  trashMode?: boolean;
  onRestore?: (id: string) => void;
  emptyMessage?: string;
  favoriteIds?: ReadonlySet<string>;
  onToggleFavorite?: (id: string) => void;
  // Date group headings. The compact Favorites list omits them.
  grouped?: boolean;
}

// Notes arrive sorted by updatedAt desc, so consecutive labels form groups.
function groupLabel(dateStr: string): string {
  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round(
    (startOfDay(new Date()) - startOfDay(new Date(dateStr))) / 86400000,
  );
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "This week";
  if (days < 31) return "This month";
  return "Earlier";
}

export default function NoteList({
  notes,
  activeNoteId,
  activeTag,
  onSelect,
  onDelete,
  onClearFilter,
  trashMode = false,
  onRestore,
  emptyMessage,
  favoriteIds,
  onToggleFavorite,
  grouped = true,
}: NoteListProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const idx = notes.findIndex((n) => n._id === activeNoteId);
    const next =
      e.key === "ArrowDown"
        ? Math.min(idx + 1, notes.length - 1)
        : Math.max(idx - 1, 0);
    const note = notes[next];
    if (!note || note._id === activeNoteId) return;
    onSelect(note._id);
    const row =
      containerRef.current?.querySelectorAll<HTMLElement>("[data-note-row]")[next];
    row?.focus();
    row?.scrollIntoView({ block: "nearest" });
  };

  if (notes.length === 0) {
    return (
      <div className="px-4 py-6 text-center text-xs text-ink-quiet">
        {activeTag ? (
          <>
            <p>No notes tagged “{activeTag}”.</p>
            {onClearFilter && (
              <TextButton onClick={onClearFilter} className="mt-1">
                Show all notes
              </TextButton>
            )}
          </>
        ) : (
          <p>{emptyMessage ?? "No notes yet"}</p>
        )}
      </div>
    );
  }

  let prevLabel: string | null = null;

  return (
    <div
      ref={containerRef}
      onKeyDown={handleKeyDown}
      className="flex flex-col gap-0.5 px-2 pb-2"
    >
      {notes.map((note) => {
        const label = groupLabel(note.updatedAt);
        const showLabel = grouped && label !== prevLabel;
        prevLabel = label;
        return (
          <div key={note._id} className="flex flex-col gap-0.5">
            {showLabel && (
              <div className="px-2 pt-2 text-xs text-ink-quiet">
                {label}
              </div>
            )}
            <NoteCard
              note={note}
              isActive={note._id === activeNoteId}
              onClick={() => onSelect(note._id)}
              onDelete={() => onDelete(note._id)}
              trashMode={trashMode}
              showStar={grouped}
              onRestore={onRestore ? () => onRestore(note._id) : undefined}
              isFavorite={favoriteIds?.has(note._id) ?? false}
              onToggleFavorite={
                onToggleFavorite ? () => onToggleFavorite(note._id) : undefined
              }
            />
          </div>
        );
      })}
    </div>
  );
}
