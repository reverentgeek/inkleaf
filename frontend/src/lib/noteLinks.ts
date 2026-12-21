// Note-link actions shared by the editor picker, the preview, the Links
// panel and the note picker dialog. Every edit is checked against the
// token's exact source first and applied as one CodeMirror transaction, so
// autosave, conflicts and undo work as for typing.
import {
  matchTitle,
  normalizeTitle,
  projectNoteLinks,
  scanNoteLinks,
  serializeNoteLink,
  mayContainNoteLinkSyntax,
} from "@inkleaf/note-links";
import { api, type Note } from "../api/client";
import { useAppStore } from "../stores/appStore";
import { flushNote, runExclusive, setBeforeSave } from "./saveNote";
import type { LinkToken, TargetState } from "./linkTypes";

// ---------------------------------------------------------------------------
// Mounted editors

export interface EditorLinkApi {
  getText(): string;
  /**
   * Replaces `from`..`to` if it still reads `expected`, as one transaction.
   * `external` keeps the change out of autosave (the server already has
   * it) while still letting undo revert it.
   */
  replaceRange(
    from: number,
    to: number,
    expected: string,
    insert: string,
    options?: { external?: boolean },
  ): boolean;
  /** Selects a range and scrolls it into view. */
  reveal(from: number, to: number): void;
  focus(): void;
}

const editors = new Map<string, EditorLinkApi>();

export function registerEditor(noteId: string, api: EditorLinkApi) {
  editors.set(noteId, api);
  return () => {
    if (editors.get(noteId) === api) editors.delete(noteId);
  };
}

export function editorFor(noteId: string): EditorLinkApi | undefined {
  return editors.get(noteId);
}

// ---------------------------------------------------------------------------
// Targets and candidates

const indexes = new WeakMap<Note[], Map<string, Note>>();
function indexOf(notes: Note[]) {
  let index = indexes.get(notes);
  if (!index) {
    index = new Map(notes.map((n) => [n._id, n]));
    indexes.set(notes, index);
  }
  return index;
}

/** Current state and title of a link target from the local store. */
export function targetInfo(
  state: ReturnType<typeof useAppStore.getState>,
  id: string,
): { state: TargetState; title: string | null } {
  const draft = state.drafts[id];
  const saved = indexOf(state.notes).get(id);
  if (saved) return { state: "active", title: draft?.note.title ?? saved.title };
  const trashed = indexOf(state.trashNotes).get(id);
  if (trashed) return { state: "trashed", title: trashed.title };
  return { state: state.notesLoaded ? "missing" : "unknown", title: null };
}

/** Active notes as the author currently sees them, drafts included. */
export function activeNotes(state = useAppStore.getState()): Note[] {
  return state.notes.map((note) => state.drafts[note._id]?.note ?? note);
}

export interface LinkCandidate {
  note: Note;
  title: string;
  /** Another active note has the same normalized title. */
  duplicate: boolean;
  excerpt: string;
}

const excerpts = new WeakMap<Note, string>();
/** A short plain excerpt that never shows a note ID. */
export function noteExcerpt(note: Note): string {
  let excerpt = excerpts.get(note);
  if (excerpt !== undefined) return excerpt;
  const head = note.markdown.slice(0, 600);
  const cut = head.lastIndexOf("\n");
  const source = note.markdown.length > 600 && cut > 0 ? head.slice(0, cut) : head;
  const text = mayContainNoteLinkSyntax(source) ? projectNoteLinks(source) : source;
  excerpt = text
    .split("\n")
    .map((line) => line.replace(/^[\s#>*+-]+|[*_`~]/g, "").trim())
    .filter((line) => line && normalizeTitle(line) !== normalizeTitle(note.title))
    .join(" ")
    .slice(0, 90);
  excerpts.set(note, excerpt);
  return excerpt;
}

/**
 * Active notes matching `query` by normalized title: exact first, then
 * prefix, word prefix and substring, newest first within each group. An
 * empty query lists recent notes. Never binds anything by itself.
 */
export function linkCandidates(
  query: string,
  notes: Note[],
  limit = 50,
): LinkCandidate[] {
  const q = normalizeTitle(query);
  const counts = new Map<string, number>();
  const keys = notes.map((note) => {
    const key = normalizeTitle(note.title);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return key;
  });
  const ranked: Array<{ note: Note; key: string; rank: number }> = [];
  notes.forEach((note, i) => {
    const key = keys[i];
    let rank: number;
    if (!q) rank = 0;
    else if (key === q) rank = 0;
    else if (key.startsWith(q)) rank = 1;
    else if (key.includes(" " + q)) rank = 2;
    else if (key.includes(q)) rank = 3;
    else return;
    ranked.push({ note, key, rank });
  });
  ranked.sort(
    (a, b) => a.rank - b.rank || b.note.updatedAt.localeCompare(a.note.updatedAt),
  );
  return ranked.slice(0, limit).map(({ note, key }) => ({
    note,
    title: note.title.trim() || "Untitled",
    duplicate: (counts.get(key) ?? 0) > 1,
    excerpt: noteExcerpt(note),
  }));
}

export function exactMatches(title: string, notes: Note[]) {
  return matchTitle(title, notes).matches;
}

// ---------------------------------------------------------------------------
// Locating tokens again

/**
 * Finds the token in `text`: at its recorded range when that still reads
 * the same source and parses as a link token there, otherwise the nearest
 * token with the same source (offsets moved), or with the same kind, label
 * and target. Null when the token is gone.
 */
export function locateToken(
  text: string,
  token: Pick<LinkToken, "start" | "end" | "literal" | "kind" | "label" | "targetId">,
): { start: number; end: number; literal: string } | null {
  if (!mayContainNoteLinkSyntax(text)) return null;
  const scan = scanNoteLinks(text);
  const all = [
    ...scan.occurrences.map((o) => ({
      start: o.start,
      end: o.end,
      kind: o.kind as LinkToken["kind"],
      label: o.label,
      targetId: o.targetId,
    })),
    ...scan.malformed.map((m) => ({
      start: m.start,
      end: m.end,
      kind: "malformed" as const,
      label: m.label,
      targetId: null,
    })),
  ];
  const nearest = <T extends { start: number }>(list: T[]) =>
    list.sort(
      (a, b) => Math.abs(a.start - token.start) - Math.abs(b.start - token.start),
    )[0];
  const sameSource = all.filter(
    (t) => text.slice(t.start, t.end) === token.literal,
  );
  const exact = sameSource.find((t) => t.start === token.start);
  const found =
    exact ??
    nearest(sameSource) ??
    nearest(
      all.filter(
        (t) =>
          t.kind === token.kind &&
          t.label === token.label &&
          t.targetId === token.targetId,
      ),
    );
  return found
    ? { start: found.start, end: found.end, literal: text.slice(found.start, found.end) }
    : null;
}

// ---------------------------------------------------------------------------
// Actions

function toast(message: string) {
  useAppStore.getState().showToast({ message });
}

/** Opens a bound target through the normal note selection. */
export function followLink(targetId: string): boolean {
  const state = useAppStore.getState();
  const info = targetInfo(state, targetId);
  if (info.state !== "active") return false;
  if (state.sidebarView !== "notes") state.setSidebarView("notes");
  state.setActiveNoteId(targetId);
  return true;
}

/**
 * Binds `token` to `note` in its source editor, after checking the token
 * is still there. One CodeMirror transaction: a single undo restores the
 * previous text. Autosave and conflicts work as for typing.
 */
export function bindToken(
  token: LinkToken,
  note: Pick<Note, "_id" | "title">,
  label: string,
): boolean {
  const editor = editorFor(token.noteId);
  if (!editor) {
    toast("Open the note to change this link.");
    return false;
  }
  const located = locateToken(editor.getText(), token);
  if (!located) {
    toast("The link changed before it could be updated. Nothing was changed.");
    return false;
  }
  const text = serializeNoteLink(label.trim() || note.title.trim() || "Untitled", note._id);
  const done = editor.replaceRange(located.start, located.end, located.literal, text);
  if (!done)
    toast("The link changed before it could be updated. Nothing was changed.");
  return done;
}

/** Replaces a token with its plain label, dropping the link. */
export function unlinkToken(token: LinkToken, plain: string): boolean {
  const editor = editorFor(token.noteId);
  if (!editor) return false;
  const located = locateToken(editor.getText(), token);
  if (!located) {
    toast("The link changed before it could be updated. Nothing was changed.");
    return false;
  }
  return editor.replaceRange(located.start, located.end, located.literal, plain);
}

export function revealToken(token: LinkToken): boolean {
  const editor = editorFor(token.noteId);
  if (!editor) return false;
  const located = locateToken(editor.getText(), token);
  if (!located) return false;
  editor.reveal(located.start, located.end);
  return true;
}

class RequestFailed extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

// A lost reply is retried with the same operation ID, so the server returns
// the committed IDs instead of creating another note.
async function postCreate(
  sourceId: string,
  body: Parameters<typeof api.links.create>[1],
) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await api.links.create(sourceId, body);
    } catch (error) {
      lastError = error;
      const status = (error as { status?: number }).status;
      if (status !== undefined && status < 500) break;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  const status = (lastError as { status?: number }).status;
  throw new RequestFailed(
    lastError instanceof Error ? lastError.message : "Request failed",
    status,
  );
}

export type CreateOutcome =
  | { status: "created"; destinationId: string }
  | { status: "duplicates"; matches: Note[] }
  /** Typing is still being saved; nothing was sent. */
  | { status: "draft-saving" }
  /** The reply was lost: the note may exist. A replay is pending. */
  | { status: "uncertain" }
  | { status: "failed" };

// Saves the source, again if the author keeps typing meanwhile. True when
// SQLite holds everything; the draft state tells why not otherwise.
async function saveSource(sourceId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await flushNote(sourceId)) return true;
    if (useAppStore.getState().drafts[sourceId]?.state !== "saving") return false;
  }
  return false;
}

type CreateBody = Parameters<typeof api.links.create>[1];
interface PendingCreate {
  body: CreateBody;
  baseUpdatedAt: string;
  located: { start: number; end: number; literal: string };
  token: LinkToken;
}

/**
 * "Create and link": saves the source first and stops if a draft remains,
 * rechecks for notes with the same title unless confirmed, then asks the
 * server to create the note and bind the token in one transaction. Edits
 * typed during the request are kept and rebased onto the saved source.
 */
export async function createAndLink(
  token: LinkToken,
  title: string,
  options: { label?: string; allowDuplicate?: boolean } = {},
): Promise<CreateOutcome> {
  const sourceId = token.noteId;
  const cleanTitle = title.trim();
  if (!cleanTitle) return { status: "failed" };
  if (!options.allowDuplicate) {
    const matches = exactMatches(cleanTitle, activeNotes());
    if (matches.length) return { status: "duplicates", matches };
  }
  if (!(await saveSource(sourceId))) {
    if (useAppStore.getState().drafts[sourceId]?.state === "saving")
      return { status: "draft-saving" };
    toast("Save the note first: its latest changes couldn’t be saved. Nothing was created.");
    return { status: "failed" };
  }
  const state = useAppStore.getState();
  const saved = state.notes.find((n) => n._id === sourceId);
  if (!saved || state.drafts[sourceId]) return { status: "draft-saving" };
  const located = locateToken(saved.markdown, token);
  if (!located) {
    toast("The link changed before the note was created. Nothing was changed.");
    return { status: "failed" };
  }
  const label = options.label?.trim() || cleanTitle;
  const body = {
    operationId: crypto.randomUUID(),
    expectedUpdatedAt: saved.updatedAt,
    start: located.start,
    end: located.end,
    expected: located.literal,
    title: cleanTitle,
    ...(label !== cleanTitle ? { label } : {}),
  };
  return sendCreate({ body, baseUpdatedAt: saved.updatedAt, located, token });
}

async function sendCreate(pending: PendingCreate): Promise<CreateOutcome> {
  const sourceId = pending.token.noteId;
  try {
    // Saves requested meanwhile wait for this write, then use its version.
    const result = await runExclusive(sourceId, async () => {
      const response = await postCreate(sourceId, pending.body);
      setBeforeSave(sourceId, null);
      applyCreated(sourceId, response, pending.baseUpdatedAt, pending.located);
      return response;
    });
    return { status: "created", destinationId: result.destinationId };
  } catch (error) {
    const status = (error as RequestFailed).status;
    if (status === undefined || status >= 500) {
      // The server may have committed. Keep the operation ID. Before the
      // source's next save, a lookup-only replay adopts a committed create,
      // so that save uses the right version; it never creates, because the
      // author may have removed the link since. Only Retry may create.
      // This state lives in memory: after a reload, a committed create the
      // client never saw makes the next save a conflict draft instead.
      setBeforeSave(sourceId, async () => {
        await replayCreate(pending, false);
      });
      useAppStore.getState().showToast({
        message: "The new note may have been created, but the reply was lost.",
        actionLabel: "Retry",
        onAction: () => void runExclusive(sourceId, () => replayCreate(pending, true)),
      });
      return { status: "uncertain" };
    }
    setBeforeSave(sourceId, null);
    toast(
      status === 409
        ? "The note changed before the link was created. Nothing was changed."
        : "Couldn’t create the note. Nothing was changed.",
    );
    return { status: "failed" };
  }
}

// One replay of a create whose reply was lost. `explicit` is the author's
// Retry, which may create the note; automatic replays only look it up.
async function replayCreate(pending: PendingCreate, explicit: boolean) {
  const sourceId = pending.token.noteId;
  try {
    const response = await api.links.create(
      sourceId,
      explicit ? pending.body : { ...pending.body, replayOnly: true },
    );
    setBeforeSave(sourceId, null);
    applyCreated(sourceId, response, pending.baseUpdatedAt, pending.located);
    if (explicit) useAppStore.getState().dismissToast();
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status !== undefined && status < 500) {
      // Not committed (NOT_COMMITTED for a lookup), or no longer possible
      // as sent. Nothing was created.
      setBeforeSave(sourceId, null);
      toast("The note wasn’t created. Choose Create and link again.");
    } else if (explicit) {
      useAppStore.getState().showToast({
        message: "Still no reply. The new note may have been created.",
        actionLabel: "Retry",
        onAction: () => void runExclusive(sourceId, () => replayCreate(pending, true)),
      });
    }
  }
}

function applyCreated(
  sourceId: string,
  response: Awaited<ReturnType<typeof api.links.create>>,
  baseUpdatedAt: string,
  located: { start: number; end: number; literal: string },
) {
  const state = useAppStore.getState();
  const draft = state.drafts[sourceId];
  const editor = editorFor(sourceId);
  const rebasing = draft && draft.note.updatedAt === baseUpdatedAt;
  // The source as the server saved it, or null when it was trashed since.
  const source =
    response.source ?? null;
  if (!rebasing && editor && source && response.sourceUpdatedAt === source.updatedAt) {
    // The editor shows the saved body. Apply the same edit without saving
    // it again, keeping it on the undo history.
    editor.replaceRange(
      located.start,
      located.end,
      located.literal,
      response.replacement,
      { external: true },
    );
  }
  let draftMarkdown: string | null = null;
  if (rebasing && !editor) {
    // Nobody is showing the draft. Apply the edit to it directly.
    const at = locateToken(draft.note.markdown, {
      ...located,
      kind: "unbound",
      label: "",
      targetId: null,
    });
    if (at)
      draftMarkdown =
        draft.note.markdown.slice(0, at.start) +
        response.replacement +
        draft.note.markdown.slice(at.end);
  }
  state.acknowledgeLinkCreate(
    source,
    response.destination,
    baseUpdatedAt,
    draftMarkdown,
  );
  if (rebasing && editor) {
    // The draft is now based on the saved source. Edit it like typing, so
    // the next save carries both the typed text and the link.
    const at = locateToken(editor.getText(), {
      ...located,
      kind: "unbound",
      label: "",
      targetId: null,
    });
    if (at) editor.replaceRange(at.start, at.end, at.literal, response.replacement);
  }
}
