// Follows one link through edits, so an action chosen for it can never land
// on another link that reads the same. Edits in the editor are followed
// exactly. When the whole text is replaced, for example by a sync, a link is
// found again only if nothing else reads the same.
import type { ChangeDesc, Text } from "@codemirror/state";

export interface Range {
  start: number;
  end: number;
}

/** One edit in an editor: the text before it and what changed. */
export interface Edit {
  before: Text;
  changes: ChangeDesc;
}

/** The text CodeMirror holds for `text`, which has `\n` line breaks only. */
export const editorForm = (text: string) =>
  text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;

const pairsBefore = (text: string, offset: number) => {
  let count = 0;
  for (let i = text.indexOf("\r\n"); i >= 0 && i < offset; i = text.indexOf("\r\n", i + 2)) count++;
  return count;
};

/** A range of `text` as a range of its editor form. */
function toEditorRange(text: string, { start, end }: Range): Range {
  if (!text.includes("\r\n")) return { start, end };
  return { start: start - pairsBefore(text, start), end: end - pairsBefore(text, end) };
}

/** A range of the editor form of `text` as a range of `text`. */
function fromEditorRange(text: string, range: Range): Range {
  if (!text.includes("\r\n")) return range;
  const raw = (offset: number) => {
    let at = offset;
    for (let i = text.indexOf("\r\n"); i >= 0 && i < at; i = text.indexOf("\r\n", i + 2)) at++;
    return at;
  };
  return { start: raw(range.start), end: raw(range.end) };
}

const mapRange = ({ start, end }: Range, changes: ChangeDesc): Range | null => {
  const from = changes.mapPos(start, 1);
  const to = changes.mapPos(end, -1);
  return to > from ? { start: from, end: to } : null;
};

/** The only place `literal` occurs in `text`, or -1. */
const onlyIndex = (text: string, literal: string) => {
  const at = text.indexOf(literal);
  return at >= 0 && text.indexOf(literal, at + 1) < 0 ? at : -1;
};

/** Links being followed, by note. They outlive the note's editor. */
const following = new Map<string, Set<TrackedLink>>();

export class TrackedLink {
  private constructor(
    private readonly noteId: string,
    private readonly literal: string,
    /** The latest text of the note this link was followed to. */
    private text: { toString(): string },
    private range: Range | null,
  ) {
    let links = following.get(noteId);
    if (!links) following.set(noteId, (links = new Set()));
    links.add(this);
  }

  /**
   * Follows `range` of `source` from now on. `editor` has the note's current
   * text and its latest edits, oldest first, when the note is open.
   */
  static start(
    noteId: string,
    source: string,
    range: Range,
    editor: { doc: Text; edits: readonly Edit[] } | null,
  ): TrackedLink {
    const form = editorForm(source);
    const at = toEditorRange(source, range);
    const link = new TrackedLink(noteId, form.slice(at.start, at.end), form, at);
    if (!editor) return link;
    const { doc, edits } = editor;
    const same = (text: Text) => text.length === form.length && text.toString() === form;
    if (!same(doc)) {
      // The link may have been found in a slightly older text. Replay the
      // edits made since then.
      let first = edits.length - 1;
      while (first >= 0 && !same(edits[first].before)) first--;
      if (first < 0) link.replaced(doc);
      else for (const edit of edits.slice(first)) link.edited(doc, edit.changes);
    }
    link.text = doc;
    return link;
  }

  /** Another follower of the same link, with its own lifetime. */
  copy(): TrackedLink {
    return new TrackedLink(this.noteId, this.literal, this.text, this.range);
  }

  get stopped() {
    return !following.get(this.noteId)?.has(this);
  }

  edited(after: Text, changes: ChangeDesc) {
    this.range = this.range && mapRange(this.range, changes);
    this.text = after;
  }

  replaced(after: Text) {
    this.range = this.find(after.toString());
    this.text = after;
  }

  // The link's range in `form`, which may be another version of the text.
  private find(form: string): Range | null {
    if (!this.range) return null;
    const text = this.text.toString();
    if (text.slice(this.range.start, this.range.end) !== this.literal) return null;
    if (text === form) return this.range;
    if (onlyIndex(text, this.literal) < 0) return null;
    const start = onlyIndex(form, this.literal);
    return start < 0 ? null : { start, end: start + this.literal.length };
  }

  /** The link's range in `text`, or null when it changed or is ambiguous. */
  in(text: string): Range | null {
    const at = this.stopped ? null : this.find(editorForm(text));
    return at && fromEditorRange(text, at);
  }

  stop() {
    const links = following.get(this.noteId);
    links?.delete(this);
    if (links && !links.size) following.delete(this.noteId);
  }
}

/** Tells the links followed in a note about an edit, or a replaced text. */
export function followChange(noteId: string, after: Text, changes: ChangeDesc | null) {
  for (const link of following.get(noteId) ?? [])
    if (changes) link.edited(after, changes);
    else link.replaced(after);
}
