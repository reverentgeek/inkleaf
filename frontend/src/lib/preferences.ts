// Device-local UI preferences. They live in this browser profile's
// localStorage only: they never reach SQLite, Atlas or the embedding queue,
// so changing them cannot mark a note dirty or trigger a provider call.

export type ViewMode = "edit" | "preview" | "split";

export interface Preferences {
  favorites: string[];
  viewMode: ViewMode;
  /**
   * Links the author chose to leave unresolved, as `dismissedLinkKey`
   * values: per source note and link text, so editing the link brings it
   * back to Needs attention.
   */
  dismissedLinks: string[];
}

interface StoredPreferences extends Preferences {
  version: 1;
}

export const PREFERENCES_KEY = "inkleaf-preferences";
const VERSION = 1;
// Bound the stored list so a corrupt or hostile value cannot grow unbounded.
const MAX_FAVORITES = 5000;
// Oldest dismissals are dropped first beyond this.
export const MAX_DISMISSED_LINKS = 2000;
const DISMISSED_KEY = /^[0-9A-Za-z_-]{1,64}:\d{1,6}:[0-9a-z]{1,16}:\d{1,7}$/;
const VIEW_MODES: readonly ViewMode[] = ["edit", "preview", "split"];

export const defaultPreferences: Preferences = {
  favorites: [],
  viewMode: "edit",
  dismissedLinks: [],
};

/**
 * Identity of one link occurrence for "Leave unresolved": the source note,
 * which repeat of the same link text this is, and that text (hashed, with
 * its length). Any edit to the link text gives a new key.
 */
export function dismissedLinkKey(noteId: string, literal: string, repeat: number) {
  // FNV-1a, 32 bits twice with different seeds.
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ literal.length;
  for (let i = 0; i < literal.length; i++) {
    const c = literal.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `${noteId}:${repeat}:${a.toString(36)}${b.toString(36)}:${literal.length}`;
}

// Keep valid, unique keys in their stored order (oldest first).
function validDismissed(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const key of value)
    if (typeof key === "string" && DISMISSED_KEY.test(key)) seen.add(key);
  return [...seen].slice(-MAX_DISMISSED_LINKS);
}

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
      dismissedLinks: validDismissed(stored.dismissedLinks),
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
  return { ...defaultPreferences, favorites: [], dismissedLinks: [] };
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
    dismissedLinks: preferences.dismissedLinks.slice(-MAX_DISMISSED_LINKS),
  };
  try {
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify(record));
    return { preferences, result: "saved" };
  } catch {
    return { preferences, result: "failed" };
  }
}
