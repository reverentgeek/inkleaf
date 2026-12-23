// Follows one link through edits, so an action chosen for it can never land
// on another link that reads the same. Positions are never guessed: when the
// text can't tell which link was meant, there is no position.

export interface Range {
  start: number;
  end: number;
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
export function fromEditorRange(text: string, range: Range): Range {
  if (!text.includes("\r\n")) return range;
  const raw = (offset: number) => {
    let at = offset;
    for (let i = text.indexOf("\r\n"); i >= 0 && i < at; i = text.indexOf("\r\n", i + 2)) at++;
    return at;
  };
  return { start: raw(range.start), end: raw(range.end) };
}

/**
 * Where `range` of `before` is in `after`, both in editor form, if the only
 * change was one replaced stretch elsewhere. Null when the range changed, or
 * when repeated text makes more than one answer possible.
 */
export function moveRange(before: string, after: string, range: Range): Range | null {
  if (before === after) return range;
  const shorter = Math.min(before.length, after.length);
  let same = 0;
  while (same < shorter && before[same] === after[same]) same++;
  let sameEnd = 0;
  while (
    sameEnd < shorter &&
    before[before.length - 1 - sameEnd] === after[after.length - 1 - sameEnd]
  )
    sameEnd++;
  // Where both could claim the same characters, neither can be trusted.
  if (range.end <= Math.min(same, shorter - sameEnd)) return range;
  if (before.length - range.start <= Math.min(sameEnd, shorter - same)) {
    const shift = after.length - before.length;
    return { start: range.start + shift, end: range.end + shift };
  }
  return null;
}

/** Follows ranges of an editor's text from the moment it is created. */
export interface TextTracker {
  /** The editor's text now, or when it was closed. */
  text(): string;
  /** Where a range of the original text is now, or null if it was edited. */
  map(range: Range): Range | null;
  stop(): void;
}

/** One link, followed from the text it was chosen in. */
export class TrackedLink {
  private readonly range: Range | null;

  constructor(
    source: string,
    range: Range,
    private readonly tracker: TextTracker | null,
  ) {
    const form = editorForm(source);
    this.base = tracker ? tracker.text() : form;
    this.range = moveRange(form, this.base, toEditorRange(source, range));
  }

  private readonly base: string;

  /** The link's range in `text`, or null when it changed or is ambiguous. */
  in(text: string): Range | null {
    if (!this.range) return null;
    const now = this.tracker ? this.tracker.map(this.range) : this.range;
    if (!now) return null;
    const form = editorForm(text);
    const at = moveRange(this.tracker ? this.tracker.text() : this.base, form, now);
    if (!at) return null;
    const literal = this.base.slice(this.range.start, this.range.end);
    return form.slice(at.start, at.end) === literal ? fromEditorRange(text, at) : null;
  }

  stop() {
    this.tracker?.stop();
  }
}
