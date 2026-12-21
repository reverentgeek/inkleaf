// Device-local UI preferences. They live in this browser profile's
// localStorage only: they never reach SQLite, Atlas or the embedding queue,
// so changing them cannot mark a note dirty or trigger a provider call.

export type ViewMode = "edit" | "preview" | "split";

export interface Preferences {
  favorites: string[];
  viewMode: ViewMode;
}

interface StoredPreferences extends Preferences {
  version: 1;
}

export const PREFERENCES_KEY = "inkleaf-preferences";
const VERSION = 1;
// Bound the stored list so a corrupt or hostile value cannot grow unbounded.
const MAX_FAVORITES = 5000;
const VIEW_MODES: readonly ViewMode[] = ["edit", "preview", "split"];

export const defaultPreferences: Preferences = {
  favorites: [],
  viewMode: "edit",
};

export function isViewMode(value: unknown): value is ViewMode {
  return VIEW_MODES.includes(value as ViewMode);
}

// Keep valid, unique IDs in their stored order and drop anything else.
function validFavorites(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || !id || id.length > 64 || seen.has(id))
      continue;
    seen.add(id);
    if (seen.size >= MAX_FAVORITES) break;
  }
  return [...seen];
}

type Stored =
  | { kind: "valid"; preferences: Preferences }
  // A later Inkleaf wrote this record. Never overwrite it.
  | { kind: "newer" }
  // Missing, corrupt or unreadable. Safe to replace.
  | { kind: "absent" };

function readStored(): Stored {
  let raw: unknown;
  try {
    raw = JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? "null");
  } catch {
    return { kind: "absent" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { kind: "absent" };
  const stored = raw as Partial<StoredPreferences> & { version?: unknown };
  if (typeof stored.version === "number" && stored.version > VERSION)
    return { kind: "newer" };
  if (stored.version !== VERSION) return { kind: "absent" };
  // Validate field by field so one bad value cannot discard the other.
  return {
    kind: "valid",
    preferences: {
      favorites: validFavorites(stored.favorites),
      viewMode: isViewMode(stored.viewMode)
        ? stored.viewMode
        : defaultPreferences.viewMode,
    },
  };
}

// Unknown versions, malformed JSON and unavailable storage fall back to
// defaults rather than blocking startup.
// With `keepNewer`, a record from a later version returns null so callers
// can keep their current session values instead.
export function readPreferences(): Preferences;
export function readPreferences(keepNewer: true): Preferences | null;
export function readPreferences(keepNewer = false): Preferences | null {
  const stored = readStored();
  if (stored.kind === "valid") return stored.preferences;
  if (stored.kind === "newer" && keepNewer) return null;
  return { ...defaultPreferences, favorites: [] };
}

export type SaveResult = "saved" | "failed" | "newer";

// Apply one change to the latest stored record, so another window's edits
// to other fields (or other favorites) are kept. `memory` is the base when
// storage holds nothing usable. The result is always the session's new
// value, even when it could not be stored.
export function updatePreferences(
  memory: Preferences,
  change: (current: Preferences) => Preferences,
): { preferences: Preferences; result: SaveResult } {
  const stored = readStored();
  const base = stored.kind === "valid" ? stored.preferences : memory;
  const preferences = change(base);
  if (stored.kind === "newer") return { preferences, result: "newer" };
  const record: StoredPreferences = {
    version: VERSION,
    favorites: preferences.favorites.slice(0, MAX_FAVORITES),
    viewMode: preferences.viewMode,
  };
  try {
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify(record));
    return { preferences, result: "saved" };
  } catch {
    return { preferences, result: "failed" };
  }
}
