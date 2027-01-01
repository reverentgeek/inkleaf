import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Plus,
  X,
  Trash2,
  ArrowLeft,
} from "lucide-react";
import InkleafLogo from "../InkleafLogo";
import NoteList from "../notes/NoteList";
import TagTree from "../tags/TagTree";
import ConfirmDialog from "../ConfirmDialog";
import { IconButton, TextButton } from "../ui";
import type { Note } from "../../api/client";
import { mod } from "../../lib/shortcuts";

interface SidebarProps {
  notes: Note[];
  filteredNotes: Note[];
  trashNotes: Note[];
  sidebarView: "notes" | "trash";
  onSetView: (view: "notes" | "trash") => void;
  activeNoteId: string | null;
  activeTag: string | null;
  expandedTagPaths: string[];
  onSelectNote: (id: string) => void;
  onDeleteNote: (id: string) => void;
  onRestoreNote: (id: string) => void;
  onPurgeNote: (id: string) => void;
  onEmptyTrash: () => void;
  onCreateNote: () => void;
  onSelectTag: (tag: string | null) => void;
  onToggleTagExpanded: (path: string) => void;
  tagsSectionOpen: boolean;
  onToggleTagsSection: () => void;
  favoriteIds: string[];
  onToggleFavorite: (id: string) => void;
  // Set while a modal drawer covers the page.
  inert?: boolean;
}

export default function Sidebar({
  notes,
  filteredNotes,
  trashNotes,
  sidebarView,
  onSetView,
  activeNoteId,
  activeTag,
  expandedTagPaths,
  onSelectNote,
  onDeleteNote,
  onRestoreNote,
  onPurgeNote,
  onEmptyTrash,
  onCreateNote,
  onSelectTag,
  onToggleTagExpanded,
  tagsSectionOpen,
  onToggleTagsSection,
  favoriteIds,
  onToggleFavorite,
  inert = false,
}: SidebarProps) {
  const [showEmptyConfirm, setShowEmptyConfirm] = useState(false);
  const favoriteSet = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  // Favorites follow the same tag filter and order as the Notes list.
  // Trashed or purged IDs simply have no active note to show.
  const favoriteNotes = useMemo(
    () => filteredNotes.filter((n) => favoriteSet.has(n._id)),
    [filteredNotes, favoriteSet],
  );
  const hasTags = useMemo(() => notes.some((n) => n.tags.length > 0), [notes]);

  if (sidebarView === "trash") {
    return (
      <aside
        inert={inert}
        className="w-68 h-full flex flex-col border-r border-ink-line bg-ink-bg"
      >
        {/* Header */}
        <div className="box-content flex h-12 shrink-0 items-center gap-2 border-b border-ink-line px-2">
          <IconButton label="Back to notes" onClick={() => onSetView("notes")}>
            <ArrowLeft size={16} />
          </IconButton>
          <span className="text-sm font-semibold text-ink-text">
            Trash
          </span>
          <span className="text-xs tabular-nums text-ink-quiet">
            {trashNotes.length}
          </span>
          {trashNotes.length > 0 && (
            <TextButton quiet className="ml-auto" onClick={() => setShowEmptyConfirm(true)}>
              Empty
            </TextButton>
          )}
        </div>
        <div className="flex-1 overflow-y-auto">
          <NoteList
            notes={trashNotes}
            activeNoteId={activeNoteId}
            onSelect={onSelectNote}
            onDelete={onPurgeNote}
            onRestore={onRestoreNote}
            trashMode
            emptyMessage="Trash is empty."
          />
        </div>
        <ConfirmDialog
          open={showEmptyConfirm}
          title="Empty Trash"
          message={`This deletes ${trashNotes.length.toLocaleString()} note${trashNotes.length === 1 ? "" : "s"} for good. You can’t undo it.`}
          confirmLabel="Empty Trash"
          onConfirm={() => {
            setShowEmptyConfirm(false);
            onEmptyTrash();
          }}
          onCancel={() => setShowEmptyConfirm(false)}
        />
      </aside>
    );
  }

  return (
    <aside
        inert={inert}
        className="w-68 h-full flex flex-col border-r border-ink-line bg-ink-bg"
      >
      {/* Header */}
      <div className="box-content flex h-12 shrink-0 items-center justify-between border-b border-ink-line pl-4 pr-2">
        <div className="flex items-center gap-2">
          <InkleafLogo size={16} />
          <span className="text-sm font-semibold text-ink-text">
            Inkleaf
          </span>
        </div>
        <IconButton label="New note" hint={`New note (${mod}N)`} onClick={onCreateNote}>
          <Plus size={16} />
        </IconButton>
      </div>

      {/* Tags section */}
      {hasTags && (
        <div className="shrink-0 border-b border-ink-line">
          <button
            onClick={onToggleTagsSection}
            aria-expanded={tagsSectionOpen}
            className="mx-2 my-1 flex h-6 items-center gap-1 rounded-sm px-2 text-xs font-semibold text-ink-quiet transition-colors hover:text-ink-text"
          >
            Tags
            {tagsSectionOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          {tagsSectionOpen && (
            <div className="max-h-48 overflow-y-auto">
              <TagTree
                notes={notes}
                activeTag={activeTag}
                expandedPaths={expandedTagPaths}
                onSelectTag={onSelectTag}
                onToggleExpand={onToggleTagExpanded}
              />
            </div>
          )}
        </div>
      )}

      {/* Favorites section. Hidden while a tag filter leaves none. */}
      {favoriteNotes.length > 0 && (
        <section aria-label="Favorites" className="shrink-0 border-b border-ink-line">
          <h2 className="px-4 pb-1 pt-2 text-xs font-semibold text-ink-quiet">Favorites</h2>
          <div className="max-h-40 overflow-y-auto">
            <NoteList
              notes={favoriteNotes}
              activeNoteId={activeNoteId}
              onSelect={onSelectNote}
              onDelete={onDeleteNote}
              favoriteIds={favoriteSet}
              onToggleFavorite={onToggleFavorite}
              grouped={false}
            />
          </div>
        </section>
      )}

      {/* Notes section. The tag tree marks the filter while it is open. */}
      <div className="flex h-8 shrink-0 items-center gap-2 px-4">
        <h2 className="text-xs font-semibold text-ink-quiet">Notes</h2>
        {activeTag && !(hasTags && tagsSectionOpen) && (
          <button
            onClick={() => onSelectTag(null)}
            className="-mr-2 ml-auto flex h-6 min-w-0 items-center gap-1 rounded-full bg-ink-selected px-2 text-xs text-ink-accent-text transition-colors hover:text-ink-text"
            title="Clear tag filter"
          >
            <span className="truncate">{activeTag}</span>
            <X size={14} className="shrink-0" />
          </button>
        )}
      </div>
      <div className="flex-1 overflow-y-auto">
        <NoteList
          notes={filteredNotes}
          activeNoteId={activeNoteId}
          activeTag={activeTag}
          onSelect={onSelectNote}
          onDelete={onDeleteNote}
          onClearFilter={() => onSelectTag(null)}
          favoriteIds={favoriteSet}
          onToggleFavorite={onToggleFavorite}
        />
      </div>

      {/* Trash entry */}
      <button
        onClick={() => onSetView("trash")}
        className="flex h-8 shrink-0 items-center gap-2 border-t border-ink-line px-4 text-xs text-ink-quiet transition-colors hover:bg-ink-raised hover:text-ink-text"
      >
        <Trash2 size={14} />
        <span>Trash</span>
        {trashNotes.length > 0 && (
          <span className="ml-auto tabular-nums">{trashNotes.length}</span>
        )}
      </button>
    </aside>
  );
}
