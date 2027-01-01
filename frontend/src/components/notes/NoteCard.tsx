import { useState } from "react";
import { Trash2, RotateCcw, Star } from "lucide-react";
import type { Note } from "../../api/client";
import ConfirmDialog from "../ConfirmDialog";
import { IconButton } from "../ui";

interface NoteCardProps {
  note: Note;
  isActive: boolean;
  onClick: () => void;
  // Normal mode: soft-delete (recoverable via toast/trash).
  onDelete: () => void;
  // Trash mode: show Restore + Delete-forever instead of the trash button.
  trashMode?: boolean;
  onRestore?: () => void;
  isFavorite?: boolean;
  onToggleFavorite?: () => void;
  // Mark a favorite. The Favorites list leaves it out.
  showStar?: boolean;
}

// First body line of the note with Markdown syntax stripped; skips lines
// that just repeat the title so the preview adds information.
function getPreview(markdown: string | undefined, title: string): string {
  if (!markdown) return "";
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("```") || line === "---") continue;
    const text = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^(?:[-*+]|\d+\.)\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .trim();
    if (!text || text === title.trim()) continue;
    return text.slice(0, 120);
  }
  return "";
}

// Relative time for today's notes, calendar date otherwise.
function formatDate(dateStr: string): string {
  const d = new Date(dateStr);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    const mins = Math.max(0, Math.floor((now.getTime() - d.getTime()) / 60000));
    if (mins < 1) return "now";
    if (mins < 60) return `${mins}m`;
    return `${Math.floor(mins / 60)}h`;
  }
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== now.getFullYear() && { year: "numeric" }),
  });
}

export default function NoteCard({
  note,
  isActive,
  onClick,
  onDelete,
  trashMode = false,
  onRestore,
  isFavorite = false,
  onToggleFavorite,
  showStar = true,
}: NoteCardProps) {
  const [showConfirm, setShowConfirm] = useState(false);

  const handleDeleteClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    // Soft delete is recoverable (undo toast + trash), so no confirmation.
    onDelete();
  };

  const handleRestoreClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onRestore?.();
  };

  const handleFavoriteClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onToggleFavorite?.();
  };

  const handlePurgeClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowConfirm(true);
  };

  const preview = getPreview(note.markdown, note.title || "");
  const date = formatDate(note.updatedAt);

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        data-note-row
        onClick={onClick}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onClick(); }}
        className={`group relative w-full cursor-pointer rounded-lg px-2 py-1 text-left transition-colors ${
          isActive ? "bg-ink-selected" : "hover:bg-ink-raised"
        }`}
      >
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-row font-medium text-ink-text">
            {note.title || "Untitled"}
          </span>
          {/* The date and star swap for the row's actions in the same slot, so
              nothing moves. */}
          <span className="relative flex min-w-12 shrink-0 items-center justify-end gap-2">
            {showStar && isFavorite && !trashMode && (
              <Star
                aria-hidden
                size={14}
                className="fill-current text-ink-accent transition-opacity group-hover:opacity-0 group-has-[:focus-visible]:opacity-0"
              />
            )}
            <span className="text-xs tabular-nums text-ink-quiet transition-opacity group-hover:opacity-0 group-has-[:focus-visible]:opacity-0">
              {date}
            </span>
            <span className="absolute -right-1 flex items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              {trashMode ? (
                <>
                  <IconButton small label="Restore note" onClick={handleRestoreClick}>
                    <RotateCcw size={14} />
                  </IconButton>
                  <IconButton small label="Delete forever" onClick={handlePurgeClick}>
                    <Trash2 size={14} />
                  </IconButton>
                </>
              ) : (
                <>
                  {onToggleFavorite && (
                    <IconButton
                      small
                      label={isFavorite ? "Remove from favorites" : "Add to favorites"}
                      onClick={handleFavoriteClick}
                      onKeyDown={(e) => {
                        // Keep Enter and Space from also selecting the row.
                        // Arrow keys still reach the list's navigation.
                        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
                      }}
                      aria-pressed={isFavorite}
                    >
                      <Star
                        size={14}
                        className={isFavorite ? "fill-current text-ink-accent" : ""}
                      />
                    </IconButton>
                  )}
                  <IconButton small label="Move to Trash" onClick={handleDeleteClick}>
                    <Trash2 size={14} />
                  </IconButton>
                </>
              )}
            </span>
          </span>
        </div>
        {preview && <p className="mt-0.5 truncate text-xs text-ink-quiet">{preview}</p>}
      </div>
      <ConfirmDialog
        open={showConfirm}
        title="Delete forever"
        message={`This deletes “${note.title || "Untitled"}” for good. You can’t undo it.`}
        confirmLabel="Delete forever"
        onConfirm={() => {
          setShowConfirm(false);
          onDelete();
        }}
        onCancel={() => setShowConfirm(false)}
      />
    </>
  );
}
