import type { Note } from "../api/client";

export interface NoteDraft {
  // updatedAt is the SQLite revision on which the draft is based.
  note: Note;
  state: "saving" | "error" | "conflict" | "recovered";
  error?: string;
  tooLarge?: boolean;
}

export type Drafts = Record<string, NoteDraft>;
const prefix = "inkleaf-draft:";

// Keep a separate key per note so typing doesn't serialize the entire library.
// Recovery is explicit: a previous window may have finished the same write.
export function readDrafts(): Drafts {
  const drafts: Drafts = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    try {
      const note: Note = JSON.parse(localStorage.getItem(key) ?? "null");
      if (
        note &&
        key === prefix + note._id &&
        typeof note.title === "string" &&
        typeof note.markdown === "string" &&
        Array.isArray(note.tags) &&
        note.tags.every((t) => typeof t === "string") &&
        typeof note.updatedAt === "string"
      ) {
        drafts[note._id] = { note, state: "recovered" };
      }
    } catch {
      // A malformed key must not prevent the remaining notes from loading.
    }
  }
  return drafts;
}

export function changeDraft(
  drafts: Drafts,
  id: string,
  draft: NoteDraft | null,
) {
  const next = { ...drafts };
  if (draft) next[id] = draft;
  else delete next[id];
  try {
    if (draft) localStorage.setItem(prefix + id, JSON.stringify(draft.note));
    else localStorage.removeItem(prefix + id);
    return { drafts: next };
  } catch {
    // Quota exhaustion must never interrupt the live save to SQLite.
    return {
      drafts: next,
      toast: {
        id: Date.now(),
        message:
          "Draft recovery storage is full. Keep this window open until saved.",
      },
    };
  }
}
