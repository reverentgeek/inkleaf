import { useState, useEffect, useCallback } from "react";
import {
  Archive,
  ArchiveRestore,
  FileInput,
  FileOutput,
  Keyboard,
  Moon,
  PanelLeft,
  PanelLeftClose,
  Search,
  Sun,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import ActionMenu, { type MenuAction } from "../ActionMenu";
import KeyboardShortcutsDialog from "../KeyboardShortcutsDialog";
import LibraryExportDialog from "../LibraryExportDialog";
import LibraryImportDialog from "../LibraryImportDialog";
import SyncStatusIndicator from "../SyncStatusIndicator";
import { useAppStore } from "../../stores/appStore";
import { useImportExport } from "../../hooks/useImportExport";
import { mod, shift } from "../../lib/shortcuts";

interface HeaderProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenSearch: () => void;
  /** Controls for the open note, beside the sidebar button. */
  children?: React.ReactNode;
  /** The button for the right panel. */
  panelToggle?: React.ReactNode;
  /** Menu actions for the open note. */
  noteActions: MenuAction[];
}

// One bar for the app and the open note. It measures itself, because the
// sidebar changes its width as much as the window does.
export default function Header({
  sidebarOpen,
  onToggleSidebar,
  onOpenSearch,
  children,
  panelToggle,
  noteActions,
}: HeaderProps) {
  const { theme, toggleTheme } = useAppStore();
  const {
    importFile,
    exportActiveNote,
    canExport,
    libraryExportOpen,
    openLibraryExport,
    closeLibraryExport,
    libraryImportOpen,
    openLibraryImport,
    closeLibraryImport,
  } = useImportExport();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      const isMod = e.metaKey || e.ctrlKey;
      if (isMod && e.key === "/") {
        e.preventDefault();
        setShortcutsOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);

  // Listen for Tauri menu event
  useEffect(() => {
    if (!isTauri()) return;
    const subscription = import("@tauri-apps/api/event").then(({ listen }) =>
      listen("show-keyboard-shortcuts", () => setShortcutsOpen((prev) => !prev)),
    );
    void subscription.catch((err) => console.error("Menu subscription failed", err));
    return () => { void subscription.then((unlisten) => unlisten(), () => {}); };
  }, []);

  return (
    <>
    <header className="@container relative z-20 border-b border-ink-border bg-ink-bg-primary">
      <div className="flex items-center gap-2 px-4 py-2">
        <button
          onClick={onToggleSidebar}
          title={`Toggle sidebar (${mod}\\)`}
          className="p-1.5 rounded hover:bg-ink-bg-secondary text-ink-text-muted hover:text-ink-text-tertiary transition-colors"
        >
          {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeft size={16} />}
        </button>
        {children}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <SyncStatusIndicator />
          {panelToggle}
          <ActionMenu
            items={[
              ...noteActions,
              noteActions.length ? null : [],
              { label: "Import Markdown file…", icon: FileInput, shortcut: `${mod}O`, onSelect: importFile },
              {
                label: "Export this note…",
                icon: FileOutput,
                shortcut: `${mod}S`,
                disabled: !canExport,
                onSelect: exportActiveNote,
              },
              { label: "Import library…", icon: ArchiveRestore, onSelect: openLibraryImport },
              { label: "Export library…", icon: Archive, onSelect: openLibraryExport },
              null,
              {
                label: theme === "dark" ? "Light theme" : "Dark theme",
                icon: theme === "dark" ? Sun : Moon,
                shortcut: `${mod}${shift}T`,
                onSelect: toggleTheme,
              },
              {
                label: "Keyboard shortcuts",
                icon: Keyboard,
                shortcut: `${mod}/`,
                onSelect: () => setShortcutsOpen(true),
              },
            ].flat()}
          />
          <button
            onClick={onOpenSearch}
            aria-label="Search"
            title={`Search (${mod}K)`}
            className="flex items-center gap-2 rounded-lg bg-ink-bg-secondary p-1.5 text-sm text-ink-text-muted transition-colors hover:bg-ink-bg-elevated @min-[640px]:px-3"
          >
            <Search size={16} />
            <span className="hidden @min-[640px]:inline">Search</span>
          </button>
        </div>
      </div>
    </header>
    <KeyboardShortcutsDialog open={shortcutsOpen} onClose={closeShortcuts} />
    <LibraryExportDialog open={libraryExportOpen} onClose={closeLibraryExport} />
    <LibraryImportDialog open={libraryImportOpen} onClose={closeLibraryImport} />
    </>
  );
}
