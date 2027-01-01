// Note-link actions shared by the editor picker, the preview, the Links
// panel and the note picker dialog. Every edit is checked against the
// token's exact source first and applied as one CodeMirror transaction, so
// autosave, conflicts and undo work as for typing.
import {
  matchTitle,
  normalizeTitle,
  projectNoteLinks,
  serializeNoteLink,
  mayContainNoteLinkSyntax,
} from "@inkleaf/note-links";
import { api, type Note } from "../api/client";
import { useAppStore } from "../stores/appStore";
import { flushNote, runExclusive, setBeforeSave } from "./saveNote";
import type { LinkToken, TargetState } from "./linkTypes";
import type { Text } from "@codemirror/state";
import { editorForm, TrackedLink, type Edit, type Range } from "./trackedLink";
import { scanForAction } from "./workerClient";

// ---------------------------------------------------------------------------
// Mounted editors

export interface EditorLinkApi {
  getText(): string;
  /** The current text and the latest edits that led to it, oldest first. */
  current(): { doc: Text; edits: readonly Edit[] };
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

/** What tells a note from others: its text if the title repeats, and its tags. */
export function candidateDetail({ note, duplicate, excerpt }: LinkCandidate) {
  const text = duplicate ? excerpt || "Empty note" : "";
  const tags = note.tags.join(", ");
  return text && tags ? `${text.replace(/[.,;:]+$/, "")}, ${tags}` : text || tags;
}

export function exactMatches(title: string, notes: Note[]) {
  return matchTitle(title, notes).matches;
}

// ---------------------------------------------------------------------------
// Following a chosen link

/** Follows `token` from now on. Call `stop` when the action ends. */
export function trackLink(token: LinkToken): TrackedLink {
  const editor = editorFor(token.noteId)?.current() ?? null;
  return TrackedLink.start(token.noteId, token.source, token, editor);
}

const LINK_CHANGED =
  "That link changed, so nothing was updated. Select it again.";

const LINK_UNCHECKED =
  "This note is too complex to check that link, so nothing was updated.";

// Edits around a link can turn it into code. Unless it was found by parsing
// this same text, check that the range is a link. Null when that failed.
async function stillLink(token: LinkToken, text: string, range: Range): Promise<boolean | null> {
  if (!token.unverified && text === editorForm(token.source)) return true;
  if (!mayContainNoteLinkSyntax(text)) return false;
  try {
    const { tokens } = await scanForAction(text);
    return tokens.some((t) => t.start === range.start && t.end === range.end);
  } catch {
    return null;
  }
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

// Replaces exactly the chosen link in its source editor, or nothing.
async function replaceLink(
  token: LinkToken,
  link: TrackedLink,
  insert: string,
): Promise<boolean> {
  // The text may change again during a check. Give up if it keeps changing.
  for (let attempt = 0; attempt < 3; attempt++) {
    const editor = editorFor(token.noteId);
    if (!editor) {
      toast("Open the note to change this link.");
      return false;
    }
    const text = editor.getText();
    const at = link.in(text);
    if (!at) break;
    const checked = await stillLink(token, text, at);
    // The author closed the picker meanwhile.
    if (link.stopped) return false;
    if (editorFor(token.noteId) !== editor || editor.getText() !== text) continue;
    if (checked === null) {
      toast(LINK_UNCHECKED);
      return false;
    }
    if (!checked) break;
    if (editor.replaceRange(at.start, at.end, text.slice(at.start, at.end), insert)) return true;
    break;
  }
  toast(LINK_CHANGED);
  return false;
}

/**
 * Binds the chosen link to `note` in its source editor. If that occurrence
 * was edited or removed, nothing changes, even if another reads the same. One
 * CodeMirror transaction: a single undo restores the previous text. Autosave
 * and conflicts work as for typing.
 */
export function bindToken(
  token: LinkToken,
  link: TrackedLink,
  note: Pick<Note, "_id" | "title">,
  label: string,
): Promise<boolean> {
  return replaceLink(
    token,
    link,
    serializeNoteLink(label.trim() || note.title.trim() || "Untitled", note._id),
  );
}

/**
 * Selects the link in its editor. This only moves the view, so when the link
 * itself is gone, the nearest one that reads the same will do.
 */
export function revealToken(token: LinkToken): boolean {
  const editor = editorFor(token.noteId);
  if (!editor) return false;
  const text = editor.getText();
  const link = trackLink(token);
  let at = link.in(text);
  link.stop();
  if (!at) {
    const literal = editorForm(token.literal);
    const before = text.lastIndexOf(literal, token.start);
    const after = text.indexOf(literal, token.start);
    const start =
      before < 0 || (after >= 0 && after - token.start < token.start - before) ? after : before;
    if (start < 0) {
      toast("That link is no longer in this note.");
      return false;
    }
    at = { start, end: start + literal.length };
  }
  editor.reveal(at.start, at.end);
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
  /** The link in the saved source, followed through edits typed since. */
  link: TrackedLink;
  sourceId: string;
}

/**
 * "Create and link": saves the source first and stops if a draft remains,
 * rechecks for notes with the same title unless confirmed, then asks the
 * server to create the note and bind the token in one transaction. Edits
 * typed during the request are kept and rebased onto the saved source.
 * `chosen` follows the link since the author picked it.
 */
export async function createAndLink(
  token: LinkToken,
  title: string,
  options: { label?: string; allowDuplicate?: boolean; chosen?: TrackedLink } = {},
): Promise<CreateOutcome> {
  // Its own follower: closing the picker must not end a create in progress.
  const link = options.chosen?.copy() ?? trackLink(token);
  const outcome = await create(token, title, link, options);
  // Only a create whose reply was lost still needs it.
  if (outcome.status !== "uncertain") link.stop();
  return outcome;
}

async function create(
  token: LinkToken,
  title: string,
  link: TrackedLink,
  options: { label?: string; allowDuplicate?: boolean },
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
  // The server checks that this range is a link before it creates anything.
  const at = link.in(saved.markdown);
  if (!at) {
    toast("That link changed, so no note was created. Select it again.");
    return { status: "failed" };
  }
  const label = options.label?.trim() || cleanTitle;
  const body = {
    operationId: crypto.randomUUID(),
    expectedUpdatedAt: saved.updatedAt,
    start: at.start,
    end: at.end,
    expected: saved.markdown.slice(at.start, at.end),
    title: cleanTitle,
    ...(label !== cleanTitle ? { label } : {}),
  };
  return sendCreate({ body, baseUpdatedAt: saved.updatedAt, link, sourceId });
}

async function sendCreate(pending: PendingCreate): Promise<CreateOutcome> {
  const { sourceId } = pending;
  try {
    // Saves requested meanwhile wait for this write, then use its version.
    const result = await runExclusive(sourceId, async () => {
      const response = await postCreate(sourceId, pending.body);
      setBeforeSave(sourceId, null);
      applyCreated(pending, response);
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
    pending.link.stop();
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
  const { sourceId } = pending;
  try {
    const response = await api.links.create(
      sourceId,
      explicit ? pending.body : { ...pending.body, replayOnly: true },
    );
    setBeforeSave(sourceId, null);
    if (explicit) useAppStore.getState().dismissToast();
    applyCreated(pending, response);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status !== undefined && status < 500) {
      // Not committed (NOT_COMMITTED for a lookup), or no longer possible
      // as sent. Nothing was created.
      setBeforeSave(sourceId, null);
      pending.link.stop();
      toast("The note wasn’t created. Select the link to try again.");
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
  { sourceId, baseUpdatedAt, link }: PendingCreate,
  response: Awaited<ReturnType<typeof api.links.create>>,
) {
  const state = useAppStore.getState();
  const draft = state.drafts[sourceId];
  const editor = editorFor(sourceId);
  const rebasing = draft && draft.note.updatedAt === baseUpdatedAt;
  // The source as the server has it now, or null when it was trashed since.
  const source = response.source ?? null;
  if (!draft && editor && source && response.sourceUpdatedAt === source.updatedAt) {
    // The editor shows the saved body. Apply the same edit without saving
    // it again, keeping it on the undo history.
    const text = editor.getText();
    const at = link.in(text);
    if (at)
      editor.replaceRange(at.start, at.end, text.slice(at.start, at.end), response.replacement, {
        external: true,
      });
  }
  let draftMarkdown: string | null = null;
  if (rebasing && !editor) {
    // Nobody is showing the draft. Apply the edit to it directly.
    const { markdown } = draft.note;
    const at = link.in(markdown);
    if (at)
      draftMarkdown =
        markdown.slice(0, at.start) + response.replacement + markdown.slice(at.end);
  }
  state.acknowledgeLinkCreate(
    source,
    response.destination,
    baseUpdatedAt,
    response.sourceUpdatedAt,
    draftMarkdown,
  );
  let placed = !rebasing || draftMarkdown !== null;
  if (rebasing && editor) {
    // The draft is now based on the version the create wrote. Edit it like
    // typing, so the next save carries both the typed text and the link. If
    // the author removed the link meanwhile, it stays removed.
    const text = editor.getText();
    const at = link.in(text);
    if (at)
      placed = editor.replaceRange(
        at.start,
        at.end,
        text.slice(at.start, at.end),
        response.replacement,
      );
  }
  if (!placed)
    toast("The new note was created but isn’t linked, because the link changed meanwhile.");
  link.stop();
}
