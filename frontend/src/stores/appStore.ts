import { create } from "zustand";
import { readDrafts, changeDraft, type Drafts, type NoteDraft } from "../lib/drafts";
import type { Note, SyncStatus } from "../api/client";
import {
  readPreferences,
  updatePreferences,
  PREFERENCES_KEY,
  type Preferences,
  type ViewMode,
} from "../lib/preferences";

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
  // Preferred view mode. Layout may show a single pane when a Split
  // doesn't fit, without changing this preference.
  viewMode: ViewMode;
  setViewMode: (mode: ViewMode) => void;

  // Favorites are stable note IDs kept in device-local preferences.
  favoriteIds: string[];
  toggleFavorite: (id: string) => void;
  // Call only after the backend confirmed a permanent deletion.
  forgetFavorites: (ids: string[]) => void;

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

// Favorites and view mode share one versioned record. Each change is
// applied to the latest stored copy, so other windows' edits survive. A
// failed write keeps the session value and warns, without displacing an
// actionable toast such as Undo.
function changePreferences(
  s: AppState,
  change: (current: Preferences) => Preferences,
) {
  const { preferences, result } = updatePreferences(
    { favorites: s.favoriteIds, viewMode: s.viewMode },
    change,
  );
  const message =
    result === "failed"
      ? "Couldn’t remember favorites or view mode. They’ll reset when you reload."
      : result === "newer"
        ? "A newer Inkleaf saved these preferences. Changes apply to this window only."
        : null;
  return {
    favoriteIds: preferences.favorites,
    viewMode: preferences.viewMode,
    ...(message && !s.toast?.onAction
      ? { toast: { id: Date.now(), message } }
      : {}),
  };
}

const initialPreferences: Preferences = readPreferences();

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

  viewMode: initialPreferences.viewMode,
  setViewMode: (mode) =>
    set((s) => {
      if (s.viewMode === mode) return s;
      // Keep this window's mode even if another window stored a different one.
      const next = changePreferences(s, (p) => ({ ...p, viewMode: mode }));
      return { ...next, viewMode: mode };
    }),

  favoriteIds: initialPreferences.favorites,
  toggleFavorite: (id) =>
    set((s) => {
      // Toggle relative to what this window shows, then apply that as an
      // add or remove on the stored list.
      const add = !s.favoriteIds.includes(id);
      const next = changePreferences(s, (p) => ({
        ...p,
        favorites: add
          ? [...p.favorites.filter((f) => f !== id), id]
          : p.favorites.filter((f) => f !== id),
      }));
      return { ...next, viewMode: s.viewMode };
    }),
  forgetFavorites: (ids) =>
    set((s) => {
      const gone = new Set(ids);
      const next = changePreferences(s, (p) => ({
        ...p,
        favorites: p.favorites.filter((id) => !gone.has(id)),
      }));
      return { ...next, viewMode: s.viewMode };
    }),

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

// Another window changed favorites. Adopt them, but keep this window's
// view mode so a layout never switches under the user.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== PREFERENCES_KEY && event.key !== null) return;
    const latest = readPreferences(true);
    if (latest) useAppStore.setState({ favoriteIds: latest.favorites });
  });
}
