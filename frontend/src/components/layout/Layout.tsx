import {
  useCallback,
  useMemo,
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import Sidebar from "./Sidebar";
import Header from "./Header";
import MarkdownEditor from "../editor/MarkdownEditor";
import type { MarkdownEditorHandle } from "../editor/MarkdownEditor";
import MarkdownPreview, {
  DeferredMarkdownPreview,
} from "../editor/MarkdownPreview";
import TagInput from "../tags/TagInput";
import RelatedNotes from "../notes/RelatedNotes";
import LinksPanel from "../notes/LinksPanel";
import NotePickerDialog from "../notes/NotePickerDialog";
import CommandPalette from "../search/CommandPalette";
import Toast from "../Toast";
import type { Note } from "../../api/client";
import type { NoteDraft } from "../../lib/drafts";
import { retrySave } from "../../lib/saveNote";
import { useNotes } from "../../hooks/useNotes";
import { useSyncStatus } from "../../hooks/useSyncStatus";
import { useAppStore } from "../../stores/appStore";
import { followLink, revealToken, targetInfo } from "../../lib/noteLinks";
import type { LinkToken } from "../../lib/linkTypes";
import {
  Eye,
  Edit3,
  Columns2,
  WrapText,
  RotateCcw,
  Trash2,
  Star,
  PanelRight,
  Clock3,
  X,
} from "lucide-react";
import InkleafLogo from "../InkleafLogo";
import ConfirmDialog from "../ConfirmDialog";
import RevisionHistory from "../notes/RevisionHistory";
import type { ViewMode } from "../../lib/preferences";
import { mod, shift } from "../../lib/shortcuts";

// Split needs at least 300 CSS px per pane. It takes priority over the
// right panel (Links and Related notes): when both don't fit, the
// panel moves to a drawer first, and only then does Split fall back to the
// editor alone. The panel width includes its border.
const SPLIT_MIN_WIDTH = 601; // 2 x 300 px panes and a 1 px divider
const SIDE_PANEL_WIDTH = 256;
type Room = "narrow" | "split" | "split-and-panel";

// Measure the workspace after the left sidebar but including the right
// panel's slot. Moving the panel in or out of that slot doesn't change the
// measured width, so the layout cannot oscillate. Measured before paint,
// and stored as a category so resizing re-renders only at thresholds.
function useRoom(element: HTMLElement | null): Room {
  const [room, setRoom] = useState<Room>("split-and-panel");
  useLayoutEffect(() => {
    if (!element) return;
    const classify = (width: number): Room =>
      width >= SPLIT_MIN_WIDTH + SIDE_PANEL_WIDTH
        ? "split-and-panel"
        : width >= SPLIT_MIN_WIDTH
          ? "split"
          : "narrow";
    setRoom(classify(element.getBoundingClientRect().width));
    const observer = new ResizeObserver(([entry]) =>
      setRoom(classify(entry.contentRect.width)),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return room;
}

// The right panel is inline on large windows (Tailwind's lg breakpoint).
const largeQuery = "(min-width: 1024px)";
function useLargeWindow() {
  const [large, setLarge] = useState(() => matchMedia(largeQuery).matches);
  useEffect(() => {
    const query = matchMedia(largeQuery);
    const update = () => setLarge(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return large;
}

// Keep in step with the handlers in App.tsx, Header.tsx and this file, and
// the shortcut list in the inkleaf-reference skill.
function isAppShortcut(e: KeyboardEvent) {
  if (!(e.metaKey || e.ctrlKey)) return false;
  const key = e.key.toLowerCase();
  if (key === "k" || key === "e" || key === "\\" || key === "/") return true;
  if (key === "n") return !e.shiftKey;
  return e.shiftKey && (key === "f" || key === "t");
}

const focusable =
  'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

const viewModes: Array<{
  mode: ViewMode;
  label: string;
  icon: typeof Edit3;
  title: string;
}> = [
  { mode: "edit", label: "Edit", icon: Edit3, title: `Edit (${mod}E)` },
  { mode: "split", label: "Split", icon: Columns2, title: "Editor and preview side by side" },
  { mode: "preview", label: "Preview", icon: Eye, title: `Preview (${mod}${shift}E)` },
];

export default function Layout() {
  const {
    sidebarOpen,
    setSidebarOpen,
    commandPaletteOpen,
    setCommandPaletteOpen,
    activeTag,
    setActiveTag,
    expandedTagPaths,
    toggleTagExpanded,
    tagsSectionOpen,
    toggleTagsSection,
    activeNoteId,
    setActiveNoteId,
    viewMode,
    setViewMode,
    sidebarView,
    setSidebarView,
    favoriteIds,
    toggleFavorite,
  } = useAppStore();

  const {
    notes,
    trashNotes,
    filteredNotes,
    activeNote,
    createNote,
    updateNote,
    saveDraftAsCopy,
    discardDraft,
    drafts,
    deleteNote,
    restoreNote,
    permanentDeleteNote,
    emptyTrash,
  } = useNotes();

  // Single poller for Atlas connectivity — everything reads s.syncStatus.
  useSyncStatus();
  const notesLoaded = useAppStore((s) => s.notesLoaded);

  const editorRef = useRef<MarkdownEditorHandle>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const focusTitleOnNextNoteRef = useRef(false);

  // The preferred mode is never changed by the window size, so widening the
  // window restores Split and the inline panel.
  const [panes, setPanes] = useState<HTMLDivElement | null>(null);
  const [workspace, setWorkspace] = useState<HTMLDivElement | null>(null);
  const room = useRoom(workspace);
  const largeWindow = useLargeWindow();
  const splitCollapsed = viewMode === "split" && room === "narrow";
  const panelFits =
    largeWindow && (viewMode !== "split" || room === "split-and-panel");
  const sidePanelOpen = useAppStore((s) => s.sidePanelOpen);
  const setSidePanelOpen = useAppStore((s) => s.setSidePanelOpen);
  const panelInline = panelFits && sidePanelOpen;
  // Split, not the window size alone, sent the panel to the drawer.
  const panelYieldedToSplit = largeWindow && !panelFits;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerToggleRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const inlinePanelRef = useRef<HTMLDivElement>(null);
  // The drawer belongs to the note workspace. It never outlives it.
  const drawerVisible = drawerOpen && !panelFits && workspace !== null;
  // The toggle is inert until the drawer is gone, so focus returns to it in
  // the effect below, after that render.
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  // A different note, or no workspace (trashed or cleared note), always
  // starts with the drawer closed, so it never reopens and steals focus.
  useEffect(() => {
    setDrawerOpen(false);
  }, [activeNoteId, workspace]);
  // Widening while the drawer is open moves the panel inline. Keep focus in
  // that panel (or the editor) instead of losing it to the page.
  const drawerWasVisible = useRef(false);
  useEffect(() => {
    const wasVisible = drawerWasVisible.current;
    drawerWasVisible.current = drawerVisible;
    const active = document.activeElement;
    // Nothing else (such as the search palette) took focus on closing.
    const focusLost = !active || active === document.body;
    if (!panelFits) {
      if (wasVisible && !drawerVisible && focusLost)
        drawerToggleRef.current?.focus();
      return;
    }
    setDrawerOpen(false);
    if (!wasVisible || !focusLost) return;
    // The editor may be inert (Preview), so fall back to the panel itself,
    // or to its button when the author has hidden it.
    const panel = inlinePanelRef.current ?? drawerToggleRef.current;
    (
      panel?.querySelector<HTMLElement>(`[role=tabpanel] :is(${focusable})`) ??
      panel
    )?.focus();
  }, [panelFits, drawerVisible]);
  // The app's own global shortcuts close the drawer first, then act on the
  // page as usual. Capture runs before their handlers. Other chords, such as
  // copy and select all, stay inside the drawer.
  useEffect(() => {
    if (!drawerVisible) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isAppShortcut(e)) closeDrawer();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [drawerVisible, closeDrawer]);
  // Move focus into the drawer when it opens.
  useEffect(() => {
    if (drawerVisible)
      drawerRef.current?.querySelector<HTMLElement>(focusable)?.focus();
  }, [drawerVisible]);
  const handleDrawerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeDrawer();
        return;
      }
      if (e.key !== "Tab" || !drawerRef.current) return;
      // Keep Tab inside the modal drawer.
      const items = [
        ...drawerRef.current.querySelectorAll<HTMLElement>(focusable),
      ];
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    },
    [closeDrawer],
  );
  const layoutMode: ViewMode = splitCollapsed ? "edit" : viewMode;
  const layoutModeRef = useRef(layoutMode);
  layoutModeRef.current = layoutMode;

  const handleFormat = useCallback(() => {
    // The editor stays mounted behind Preview. Format only what is visible.
    if (layoutModeRef.current === "preview") return;
    editorRef.current?.format();
  }, []);

  // Preview must not leave keystrokes going to the hidden editor, so drop
  // its focus explicitly rather than relying on inert focus fixup. Leaving
  // Preview returns focus there, with its selection intact, if nothing
  // else took focus in the meantime.
  const previousLayoutRef = useRef(layoutMode);
  useLayoutEffect(() => {
    const previous = previousLayoutRef.current;
    previousLayoutRef.current = layoutMode;
    const active = document.activeElement;
    if (layoutMode === "preview") {
      if (active instanceof HTMLElement && panes?.firstElementChild?.contains(active))
        active.blur();
      return;
    }
    if (previous === "preview" && (!active || active === document.body))
      editorRef.current?.focus();
  }, [layoutMode, panes]);

  const handleCreateNote = useCallback(() => {
    focusTitleOnNextNoteRef.current = true;
    createNote();
  }, [createNote]);

  // Cmd+Shift+F: Format markdown; Cmd+N: New note
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isMod = e.metaKey || e.ctrlKey;
      if (isMod && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        handleFormat();
      }
      if (isMod && !e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        handleCreateNote();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleFormat, handleCreateNote]);

  // A restored activeNoteId may point at a note permanently deleted elsewhere —
  // clear it once loaded, but keep it if it lives in the trash (previewable).
  useEffect(() => {
    if (
      notes.length > 0 &&
      activeNoteId &&
      !notes.some((n) => n._id === activeNoteId) &&
      !trashNotes.some((n) => n._id === activeNoteId)
    ) {
      setActiveNoteId(null);
    }
  }, [notes, trashNotes, activeNoteId, setActiveNoteId]);

  // Focus the title after creating a note so typing replaces "Untitled".
  useEffect(() => {
    if (focusTitleOnNextNoteRef.current && activeNoteId) {
      focusTitleOnNextNoteRef.current = false;
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [activeNoteId]);

  const currentNote = activeNote;
  const draft = currentNote ? drafts[currentNote._id] : undefined;
  const savedCurrentNote = useAppStore((s) =>
    currentNote
      ? s.notes.find((note) => note._id === currentNote._id)
      : undefined,
  );

  // Edits apply to the note the input was rendered for, never to whichever
  // note is active when the event arrives.
  const handleTitleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const id = e.currentTarget.dataset.noteId;
      if (!id || id !== activeNoteId) return;
      updateNote(id, { title: e.target.value });
    },
    [activeNoteId, updateNote],
  );

  const handleMarkdownChange = useCallback(
    (markdown: string) => {
      if (!activeNoteId) return;
      updateNote(activeNoteId, { markdown });
    },
    [activeNoteId, updateNote],
  );

  const handleTagsChange = useCallback(
    (tags: string[]) => {
      if (!activeNoteId) return;
      updateNote(activeNoteId, { tags });
    },
    [activeNoteId, updateNote],
  );

  const handleDeleteNote = useCallback(
    (id: string) => {
      deleteNote(id);
    },
    [deleteNote],
  );

  const handleSelectFromSearch = useCallback(
    (id: string) => {
      setActiveNoteId(id);
    },
    [setActiveNoteId],
  );

  // One entry point for note-link actions from the editor (modifier-click)
  // and the preview. Active targets open through the normal selection;
  // anything else asks the author, never substituting a same-title note.
  // Read-only views (Trash) only follow links.
  const linkActionFor = useCallback(
    (readOnly: boolean) => (token: LinkToken) => {
      const state = useAppStore.getState();
      if (token.kind === "bound" && token.targetId) {
        const info = targetInfo(state, token.targetId);
        if (info.state === "active") {
          closeDrawer();
          followLink(token.targetId);
          return;
        }
        if (readOnly) {
          if (info.state === "trashed") state.setActiveNoteId(token.targetId);
          return;
        }
        if (info.state === "unknown") return;
        state.setLinkRequest({ token, problem: info.state });
        return;
      }
      if (readOnly) return;
      state.setLinkRequest({
        token,
        problem: token.kind === "unbound" ? "unbound" : "malformed",
      });
    },
    [closeDrawer],
  );
  const handleLinkAction = useMemo(() => linkActionFor(false), [linkActionFor]);
  const handleReadOnlyLinkAction = useMemo(
    () => linkActionFor(true),
    [linkActionFor],
  );
  const sidePanelTab = useAppStore((s) => s.sidePanelTab);
  const setSidePanelTab = useAppStore((s) => s.setSidePanelTab);
  const linkRequest = useAppStore((s) => s.linkRequest);
  const setLinkRequest = useAppStore((s) => s.setLinkRequest);
  // A picker belongs to the note it edits.
  useEffect(() => {
    const request = useAppStore.getState().linkRequest;
    if (request && request.token.noteId !== activeNoteId) setLinkRequest(null);
  }, [activeNoteId, setLinkRequest]);
  // A reveal waits for its note to open. Drop it when another note opens
  // instead, or when its note never opens, so it can't fire much later.
  const revealRequest = useAppStore((s) => s.revealRequest);
  const revealNoteSeen = useRef(activeNoteId);
  useEffect(() => {
    const switched = revealNoteSeen.current !== activeNoteId;
    revealNoteSeen.current = activeNoteId;
    if (!revealRequest || revealRequest.noteId === activeNoteId) return;
    const clear = () => {
      const state = useAppStore.getState();
      if (state.revealRequest?.nonce === revealRequest.nonce) state.requestReveal(null);
    };
    if (switched) {
      clear();
      return;
    }
    const timer = setTimeout(clear, 2000);
    return () => clearTimeout(timer);
  }, [revealRequest, activeNoteId]);
  const handleRestoreActive = useCallback(
    (id: string) => {
      restoreNote(id);
      setSidebarView("notes"); // keep it selected; it's now editable again
    },
    [restoreNote, setSidebarView],
  );

  const handlePurgeActive = useCallback(
    (id: string) => {
      permanentDeleteNote(id);
      setActiveNoteId(null);
    },
    [permanentDeleteNote, setActiveNoteId],
  );

  const isTrashed = !!currentNote?.deletedAt;
  const editable = !!currentNote && !isTrashed;
  const serverDown = useAppStore((s) => s.syncStatus?.lastError === "Backend unreachable");
  const saveProblem = editable && draft && draft.state !== "saving" ? draft : undefined;
  const isFavorite = !!currentNote && favoriteIds.includes(currentNote._id);
  const [discardTarget, setDiscardTarget] = useState<NoteDraft | null>(null);
  const [showPurgeConfirm, setShowPurgeConfirm] = useState(false);
  const [historyId, setHistoryId] = useState<string | null>(null);

  useEffect(() => {
    setHistoryId(null);
  }, [activeNoteId]);

  const handleHistoryCopy = useCallback(
    (note: Note) => {
      const state = useAppStore.getState();
      if (state.activeNoteId === historyId) state.addNote(note);
      else
        state.setNotes([
          note,
          ...state.notes.filter((item) => item._id !== note._id),
        ]);
    },
    [historyId],
  );
  const handleHistoryReplace = useCallback(
    (note: Note, expectedUpdatedAt: string) => {
      const state = useAppStore.getState();
      const current = state.notes.find((item) => item._id === note._id);
      if (current?.updatedAt !== expectedUpdatedAt) return;
      state.setNotes([
        note,
        ...state.notes.filter((item) => item._id !== note._id),
      ]);
    },
    [],
  );

  const handleEmptyTrash = useCallback(() => {
    emptyTrash();
    if (isTrashed) setActiveNoteId(null);
  }, [emptyTrash, isTrashed, setActiveNoteId]);

  return (
    <div className="flex h-screen overflow-hidden bg-ink-bg-primary">
      {/* Sidebar. Inert behind the modal drawer. */}
      {sidebarOpen && (
        <Sidebar
          inert={drawerVisible}
          notes={notes}
          filteredNotes={filteredNotes}
          trashNotes={trashNotes}
          sidebarView={sidebarView}
          onSetView={setSidebarView}
          activeNoteId={activeNoteId}
          activeTag={activeTag}
          expandedTagPaths={expandedTagPaths}
          onSelectNote={setActiveNoteId}
          onDeleteNote={handleDeleteNote}
          onRestoreNote={restoreNote}
          onPurgeNote={permanentDeleteNote}
          onEmptyTrash={handleEmptyTrash}
          onCreateNote={handleCreateNote}
          onSelectTag={setActiveTag}
          onToggleTagExpanded={toggleTagExpanded}
          tagsSectionOpen={tagsSectionOpen}
          onToggleTagsSection={toggleTagsSection}
          favoriteIds={favoriteIds}
          onToggleFavorite={toggleFavorite}
        />
      )}

      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0" inert={drawerVisible}>
        <Header
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
          onOpenSearch={() => setCommandPaletteOpen(true)}
          noteActions={
            editable
              ? [
                  {
                    label: "Format",
                    icon: WrapText,
                    shortcut: `${mod}${shift}F`,
                    disabled: layoutMode === "preview",
                    onSelect: handleFormat,
                  },
                  {
                    label: "Revision history",
                    icon: Clock3,
                    disabled: !savedCurrentNote,
                    onSelect: () => setHistoryId(currentNote._id),
                  },
                ]
              : []
          }
          panelToggle={
            editable && (
              <button
                ref={drawerToggleRef}
                onClick={() =>
                  panelFits ? setSidePanelOpen(!sidePanelOpen) : setDrawerOpen(true)
                }
                aria-label="Links and related notes"
                aria-expanded={panelInline || drawerVisible}
                aria-haspopup={panelFits ? undefined : "dialog"}
                title={
                  panelYieldedToSplit
                    ? "Links and related notes, moved to a drawer to make room for Split"
                    : "Links and related notes"
                }
                className={`rounded p-1.5 text-ink-text-muted transition-colors hover:bg-ink-bg-secondary hover:text-ink-text-tertiary outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60 ${
                  panelInline ? "bg-ink-bg-secondary" : ""
                }`}
              >
                <PanelRight size={16} />
              </button>
            )
          }
        >
          {editable && (
            <>
              <div
                role="group"
                aria-label="View mode"
                className="flex shrink-0 rounded-lg bg-ink-bg-secondary/50 p-0.5"
              >
                {viewModes.map(({ mode, label, icon: Icon, title }) => (
                  <button
                    key={mode}
                    onClick={() => setViewMode(mode)}
                    aria-label={label}
                    aria-pressed={viewMode === mode}
                    title={
                      mode === "split" && splitCollapsed
                        ? "Split needs a wider window. Showing the editor."
                        : title
                    }
                    className={`flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60 ${
                      viewMode === mode
                        ? "bg-ink-bg-elevated text-ink-text-secondary"
                        : "text-ink-text-muted hover:text-ink-text-tertiary"
                    }`}
                  >
                    <Icon size={14} />
                    <span className="hidden @min-[510px]:inline">{label}</span>
                  </button>
                ))}
              </div>
              <span role="status" className="min-w-0 truncate text-xs text-ink-text-muted">
                {!draft ? "Saved locally" : draft.state === "saving" ? "Saving…" : ""}
              </span>
            </>
          )}
        </Header>

        {/* Only present when something needs saying. */}
        {(serverDown || saveProblem || (editable && splitCollapsed)) && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-ink-border px-6 py-1.5 text-xs">
            {serverDown && (
              <span role="alert" className="text-ink-danger-light">
                Local server unavailable
              </span>
            )}
            {saveProblem && (
              <>
                <span role="alert" title={saveProblem.error} className="text-ink-danger-light">
                  {saveProblem.state === "conflict"
                    ? "Note changed elsewhere"
                    : saveProblem.state === "recovered"
                      ? "Recovered draft"
                      : saveProblem.tooLarge
                        ? "Too large to save (8 MB limit)"
                        : "Save failed"}
                </span>
                {saveProblem.state !== "conflict" && !saveProblem.tooLarge && (
                  <button
                    className="py-1 text-ink-accent-light hover:underline"
                    onClick={() => void retrySave(saveProblem.note._id)}
                  >
                    Retry
                  </button>
                )}
                {!saveProblem.tooLarge && (
                  <button
                    className="py-1 text-ink-accent-light hover:underline"
                    onClick={() => void saveDraftAsCopy(saveProblem.note._id)}
                  >
                    Save as copy
                  </button>
                )}
                <button
                  className="py-1 text-ink-danger-light hover:underline"
                  onClick={() => setDiscardTarget(saveProblem)}
                >
                  Discard
                </button>
              </>
            )}
            {editable && splitCollapsed && (
              <span data-testid="split-collapsed" className="text-ink-text-muted">
                Widen the window to see Split
              </span>
            )}
          </div>
        )}

        {currentNote && isTrashed ? (
          /* Trashed note: read-only preview with restore / delete-forever */
          <div className="flex-1 flex flex-col overflow-hidden">
            <div className="flex items-center gap-3 px-6 py-2.5 border-b border-ink-border bg-ink-bg-secondary/40">
              <Trash2 size={14} className="shrink-0 text-ink-text-faint" />
              <span className="text-xs text-ink-text-muted">
                In Trash
                {currentNote.deletedAt &&
                  ` — deleted ${new Date(currentNote.deletedAt).toLocaleString()}`}
              </span>
              <div className="ml-auto flex items-center gap-2">
                <button
                  onClick={() => handleRestoreActive(currentNote._id)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-ink-text-secondary hover:bg-ink-bg-secondary transition-colors"
                >
                  <RotateCcw size={13} />
                  Restore
                </button>
                <button
                  onClick={() => setShowPurgeConfirm(true)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-ink-danger hover:bg-ink-danger-hover text-white transition-colors"
                >
                  <Trash2 size={13} />
                  Delete forever
                </button>
              </div>
            </div>
            <div className="px-6 pt-4 pb-2">
              <h1 className="text-2xl font-bold text-ink-text-primary">
                {currentNote.title || "Untitled"}
              </h1>
            </div>
            {currentNote.tags && currentNote.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 px-6 pb-3">
                {currentNote.tags.map((tag) => (
                  <span
                    key={tag}
                    className="px-2 py-0.5 rounded-full bg-ink-bg-secondary text-[11px] text-ink-text-muted"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}
            <div className="flex-1 overflow-hidden">
              <MarkdownPreview
                content={currentNote.markdown || ""}
                noteId={currentNote._id}
                readOnly
                onLinkAction={handleReadOnlyLinkAction}
              />
            </div>
          </div>
        ) : currentNote ? (
          <div
            ref={setWorkspace}
            data-panel={panelInline ? "inline" : panelFits ? "hidden" : "drawer"}
            className="flex-1 flex overflow-hidden"
          >
            {/* Editor area */}
            <div className="flex-1 flex flex-col min-w-0">
              {/* Title input */}
              <div className="flex items-center gap-2 px-6 pt-4 pb-2">
                {/* One element per note: input that arrives after a switch,
                    such as a late autocorrect or IME commit, stays with the
                    note it was typed into instead of editing the next one. */}
                <input
                  key={currentNote._id}
                  ref={titleInputRef}
                  value={currentNote.title}
                  onChange={handleTitleChange}
                  data-note-id={currentNote._id}
                  placeholder="Note title"
                  className="min-w-0 flex-1 bg-transparent text-2xl font-bold text-ink-text-primary outline-none placeholder:text-ink-text-placeholder"
                />
                <button
                  onClick={() => toggleFavorite(currentNote._id)}
                  aria-pressed={isFavorite}
                  aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
                  title={isFavorite ? "Remove from favorites" : "Add to favorites"}
                  className={`shrink-0 rounded p-1.5 transition-colors hover:bg-ink-bg-secondary ${
                    isFavorite
                      ? "text-ink-accent-light"
                      : "text-ink-text-faint hover:text-ink-text-tertiary"
                  }`}
                >
                  <Star size={18} className={isFavorite ? "fill-current" : ""} />
                </button>
              </div>

              {/* Tags */}
              <div className="px-6 pb-3">
                <TagInput
                  key={currentNote._id}
                  tags={currentNote.tags || []}
                  onChange={handleTagsChange}
                />
              </div>

              {/* Editor / Split / Preview. One CodeMirror instance stays
                  mounted in the first slot through every mode and width, so
                  cursor, undo history and the Find panel survive. Preview
                  hides it with visibility (keeping its scroll position) and
                  inert (removing it from focus and the accessibility tree). */}
              <div
                ref={setPanes}
                data-layout={layoutMode}
                className="relative flex-1 flex overflow-hidden"
              >
                <div
                  data-pane="editor"
                  inert={layoutMode === "preview"}
                  aria-hidden={layoutMode === "preview" || undefined}
                  className={
                    layoutMode === "preview"
                      ? "invisible absolute inset-0"
                      : "min-w-0 flex-1 basis-0"
                  }
                >
                  <MarkdownEditor
                    ref={editorRef}
                    key={activeNoteId}
                    noteId={currentNote._id}
                    onChange={handleMarkdownChange}
                    onLinkAction={handleLinkAction}
                  />
                </div>
                {layoutMode !== "edit" && (
                  <div
                    data-pane="preview"
                    className={`min-w-0 flex-1 basis-0 ${
                      layoutMode === "split" ? "border-l border-ink-border" : ""
                    }`}
                  >
                    <DeferredMarkdownPreview
                      key={currentNote._id}
                      content={currentNote.markdown || ""}
                      noteId={currentNote._id}
                      onLinkAction={handleLinkAction}
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Right panel: inline when it fits beside the chosen layout,
                otherwise in a drawer opened from the header. */}
            {panelInline && (
              <div
                ref={inlinePanelRef}
                tabIndex={-1}
                data-testid="side-panel"
                className="flex w-64 shrink-0 flex-col border-l border-ink-border outline-none"
              >
                <div className="border-b border-ink-border">
                  <SidePanelTabs tab={sidePanelTab} onChange={setSidePanelTab} />
                </div>
                <div
                  role="tabpanel"
                  id={`side-panel-${sidePanelTab}`}
                  aria-labelledby={`side-tab-${sidePanelTab}`}
                  className="min-h-0 flex-1"
                >
                  {sidePanelTab === "links" ? (
                    <LinksPanel
                      noteId={currentNote._id}
                      markdown={currentNote.markdown || ""}
                    />
                  ) : (
                    <RelatedNotes noteId={activeNoteId} onSelect={setActiveNoteId} />
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Empty state */
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center">
              <div className="mb-4 flex justify-center">
                <InkleafLogo size={64} />
              </div>
              {/* The sidebar already says when the library is empty. */}
              {notesLoaded && (notes.length > 0 || sidebarView === "trash") && (
                <h2 className="text-lg font-medium text-ink-text-muted">
                  No note selected
                </h2>
              )}
              <button
                onClick={handleCreateNote}
                className="mt-4 px-4 py-2 rounded-lg bg-ink-accent hover:bg-ink-accent-hover text-white text-sm transition-colors"
              >
                Create note
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Right panel drawer. Outside the main column so that column, the
          header and the sidebar can be inert while it is open. */}
      {drawerVisible && (
        <div className="fixed inset-0 z-40">
          <div
            aria-hidden
            className="absolute inset-0 bg-black/40"
            onClick={closeDrawer}
          />
          <div
            ref={drawerRef}
            id="side-panel-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={sidePanelTab === "links" ? "Links" : "Related notes"}
            onKeyDown={handleDrawerKeyDown}
            className="absolute right-0 top-0 flex h-full w-72 max-w-[85vw] flex-col border-l border-ink-border bg-ink-bg-primary shadow-2xl"
          >
            <div className="flex items-start justify-between border-b border-ink-border pr-2">
              <SidePanelTabs tab={sidePanelTab} onChange={setSidePanelTab} />
              <button
                onClick={closeDrawer}
                aria-label="Close panel"
                title="Close (Esc)"
                className="mt-1.5 rounded p-1 text-ink-text-faint hover:bg-ink-bg-secondary hover:text-ink-text-tertiary outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60"
              >
                <X size={14} />
              </button>
            </div>
            <div
              role="tabpanel"
              id={`side-panel-${sidePanelTab}`}
              aria-labelledby={`side-tab-${sidePanelTab}`}
              className="min-h-0 flex-1 overflow-y-auto"
            >
              {sidePanelTab === "links" && currentNote ? (
                <LinksPanel
                  noteId={currentNote._id}
                  markdown={currentNote.markdown || ""}
                  onFollow={closeDrawer}
                />
              ) : (
                <RelatedNotes
                  noteId={activeNoteId}
                  onSelect={(id) => {
                    closeDrawer();
                    setActiveNoteId(id);
                  }}
                />
              )}
            </div>
          </div>
        </div>
      )}
      {/* Command Palette */}
      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onSelectNote={handleSelectFromSearch}
      />

      {linkRequest && (
        <NotePickerDialog
          key={`${linkRequest.token.noteId}:${linkRequest.token.start}:${linkRequest.token.literal}`}
          request={linkRequest}
          onClose={() => setLinkRequest(null)}
          onShow={
            layoutMode === "preview"
              ? undefined
              : () => {
                  setLinkRequest(null);
                  closeDrawer();
                  revealToken(linkRequest.token);
                }
          }
        />
      )}

      {/* Undo / status toast */}
      <Toast />

      {savedCurrentNote && historyId === savedCurrentNote._id && (
        <RevisionHistory
          key={historyId}
          note={savedCurrentNote}
          draft={draft}
          onClose={() => setHistoryId(null)}
          onCopy={handleHistoryCopy}
          onReplace={handleHistoryReplace}
        />
      )}

      <ConfirmDialog
        open={!!discardTarget}
        title="Discard draft?"
        message="This removes your unsaved changes and the recovery copy. Any saved version stays intact. This cannot be undone."
        confirmLabel="Discard draft"
        onConfirm={() => {
          if (discardTarget) discardDraft(discardTarget);
          setDiscardTarget(null);
        }}
        onCancel={() => setDiscardTarget(null)}
      />

      <ConfirmDialog
        open={showPurgeConfirm}
        title="Delete forever"
        message={`Permanently delete "${currentNote?.title || "Untitled"}"? This cannot be undone.`}
        confirmLabel="Delete forever"
        onConfirm={() => {
          setShowPurgeConfirm(false);
          if (currentNote) handlePurgeActive(currentNote._id);
        }}
        onCancel={() => setShowPurgeConfirm(false)}
      />
    </div>
  );
}

// Links and Related notes share the right panel. Arrow keys move between
// the tabs, and only the selected tab is in the Tab order.
function SidePanelTabs({
  tab,
  onChange,
}: {
  tab: "links" | "related";
  onChange: (tab: "links" | "related") => void;
}) {
  const tabs = [
    { id: "links" as const, label: "Links" },
    { id: "related" as const, label: "Related" },
  ];
  return (
    <div
      role="tablist"
      aria-label="Side panel"
      className="flex gap-1 px-2 pt-2"
      onKeyDown={(e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        const next = tab === "links" ? "related" : "links";
        onChange(next);
        (e.currentTarget.querySelector(`#side-tab-${next}`) as HTMLElement | null)?.focus();
      }}
    >
      {tabs.map((t) => (
        <button
          key={t.id}
          id={`side-tab-${t.id}`}
          role="tab"
          aria-selected={tab === t.id}
          aria-controls={`side-panel-${t.id}`}
          tabIndex={tab === t.id ? 0 : -1}
          onClick={() => onChange(t.id)}
          className={`rounded-t px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60 ${
            tab === t.id
              ? "bg-ink-bg-secondary text-ink-text-secondary"
              : "text-ink-text-faint hover:text-ink-text-tertiary"
          }`}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
