import { create } from "zustand";
import { readDrafts, changeDraft, type Drafts, type NoteDraft } from "../lib/drafts";
import type { Note, SyncStatus } from "../api/client";

type Theme = "light" | "dark";

export interface Toast {
  id: number;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

interface AppState {
  // Notes
  notes: Note[];
  setNotes: (notes: Note[]) => void;
  drafts: Drafts;
  setDraft: (id: string, draft: NoteDraft | null) => void;
  discardDraft: (draft: NoteDraft) => void;
  acknowledgeSave: (saved: Note, submitted: NoteDraft) => void;
  addNote: (note: Note, recovered?: NoteDraft) => void;
  trashNotes: Note[];
  setTrashNotes: (notes: Note[]) => void;
  activeNoteId: string | null;
  setActiveNoteId: (id: string | null) => void;

  // Sidebar view: active notes vs. trash
  sidebarView: "notes" | "trash";
  setSidebarView: (view: "notes" | "trash") => void;

  // Transient toast (e.g. undo after delete)
  toast: Toast | null;
  showToast: (toast: Omit<Toast, "id">) => void;
  dismissToast: () => void;

  // UI
  theme: Theme;
  toggleTheme: () => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;
  viewMode: "edit" | "preview";
  setViewMode: (mode: "edit" | "preview") => void;

  // Tag navigation
  activeTag: string | null;
  setActiveTag: (tag: string | null) => void;
  expandedTagPaths: string[];
  toggleTagExpanded: (path: string) => void;
  tagsSectionOpen: boolean;
  toggleTagsSection: () => void;

  // Sync status (null until the first poll completes)
  syncStatus: SyncStatus | null;
  setSyncStatus: (status: SyncStatus) => void;
}

// Preference storage is best-effort. Return a warning as part of the same
// state transition so a quota error cannot undo a successful SQLite write.
function savePreference(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return {};
  } catch {
    return {
      toast: {
        id: Date.now(),
        message: "Couldn’t remember this preference. Check browser storage.",
      },
    };
  }
}

export const useAppStore = create<AppState>((set) => ({
  notes: [],
  setNotes: (notes) => set({ notes }),
  drafts: readDrafts(),
  setDraft: (id, draft) => set((s) => changeDraft(s.drafts, id, draft)),
  discardDraft: (draft) => set((s) => {
    const id = draft.note._id;
    // A confirmation only applies to the draft the user saw.
    if (draft.state === "saving" || s.drafts[id] !== draft) return s;
    const orphan = s.activeNoteId === id &&
      !s.notes.some((n) => n._id === id) && !s.trashNotes.some((n) => n._id === id);
    return {
      ...changeDraft(s.drafts, id, null),
      ...(orphan ? { activeNoteId: null, ...savePreference("inkleaf-active-note", null) } : {}),
    };
  }),
  acknowledgeSave: (saved, submitted) => set((s) => {
    const id = saved._id;
    const current = s.drafts[id];
    // More typing while the PUT was in flight must use its returned revision.
    const next = current && current !== submitted
      ? { ...current, note: { ...current.note, updatedAt: saved.updatedAt } }
      : null;
    const latest = s.notes.find((n) => n._id === id);
    const note = latest && latest.updatedAt > saved.updatedAt ? latest : saved;
    return {
      ...changeDraft(s.drafts, id, next),
      notes: [note, ...s.notes.filter((n) => n._id !== id)],
    };
  }),
  addNote: (note, recovered) => set((s) => {
    const id = recovered?.note._id;
    const unchanged = recovered && id && s.drafts[id] === recovered;
    const select = !recovered || (unchanged && s.activeNoteId === id);
    return {
      ...(unchanged ? changeDraft(s.drafts, id, null) : {}),
      notes: [note, ...s.notes.filter((n) => n._id !== note._id)],
      ...(select ? {
        activeNoteId: note._id,
        sidebarView: "notes" as const,
        ...savePreference("inkleaf-active-note", note._id),
      } : {}),
    };
  }),
  trashNotes: [],
  setTrashNotes: (trashNotes) => set({ trashNotes }),

  sidebarView: "notes",
  setSidebarView: (sidebarView) => set({ sidebarView }),

  toast: null,
  showToast: (toast) => set({ toast: { ...toast, id: Date.now() } }),
  dismissToast: () => set({ toast: null }),

  activeNoteId: localStorage.getItem("inkleaf-active-note"),
  setActiveNoteId: (id) => set({
    activeNoteId: id,
    ...savePreference("inkleaf-active-note", id),
  }),

  theme: (localStorage.getItem("inkleaf-theme") as Theme) || "dark",
  toggleTheme: () =>
    set((s) => {
      const next = s.theme === "dark" ? "light" : "dark";
      return { theme: next, ...savePreference("inkleaf-theme", next) };
    }),

  sidebarOpen: true,
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  commandPaletteOpen: false,
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),

  viewMode: "edit",
  setViewMode: (mode) => set({ viewMode: mode }),

  activeTag: localStorage.getItem("inkleaf-active-tag"),
  setActiveTag: (tag) => set({
    activeTag: tag,
    activeNoteId: null,
    ...savePreference("inkleaf-active-tag", tag),
    ...savePreference("inkleaf-active-note", null),
  }),
  expandedTagPaths: JSON.parse(localStorage.getItem("inkleaf-expanded-tags") || "[]"),
  toggleTagExpanded: (path) =>
    set((s) => {
      const next = s.expandedTagPaths.includes(path)
        ? s.expandedTagPaths.filter((p) => p !== path)
        : [...s.expandedTagPaths, path];
      return { expandedTagPaths: next, ...savePreference("inkleaf-expanded-tags", JSON.stringify(next)) };
    }),
  tagsSectionOpen: localStorage.getItem("inkleaf-tags-open") !== "false",
  toggleTagsSection: () =>
    set((s) => {
      const next = !s.tagsSectionOpen;
      return { tagsSectionOpen: next, ...savePreference("inkleaf-tags-open", String(next)) };
    }),

  syncStatus: null,
  setSyncStatus: (status) => set({ syncStatus: status }),
}));
