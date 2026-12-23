/**
 * Shared note-link syntax for Inkleaf.
 *
 * Two forms are recognized inside ordinary Markdown text:
 *
 * - `[[Title]]` is an **unbound** title reference. It never resolves by
 *   itself. Suggestions may offer matching notes, but nothing binds until
 *   the author chooses one.
 * - `[Label](inkleaf:note/<24-hex ObjectId>)` is a standard Markdown inline
 *   link **bound** to that exact note. Renaming the destination changes
 *   neither the ID nor the authored label.
 *
 * Parsing uses the same micromark/mdast GFM stack as the preview
 * (`react-markdown` + `remark-gfm`), so code, raw HTML, images, external
 * links and escaped syntax are literal exactly where the preview treats them
 * as literal. Offsets are UTF-16 code unit indexes into the original string,
 * suitable for `String.prototype.slice` and CodeMirror positions.
 *
 * Deliberate rules:
 * - `![[Title]]` (an embed elsewhere) is literal and reported nowhere.
 *   Escaping the `!` makes the `[[Title]]` a reference again.
 * - A `[[…]]` never spans lines, brackets or other inline nodes, so
 *   `[[*Title*]]` and `[[a `b`]]` stay literal.
 * - When `[Title]` is a defined link reference, `[[Title]]` is a reference
 *   link in CommonMark and is not reported.
 * - Text between inline HTML tags is Markdown, so references there count.
 *   HTML blocks are literal.
 * - A `[[` inside a URL that the preview autolinks is part of that URL. A
 *   URL that starts inside the brackets, as in `[[www.example.com]]`, is
 *   part of a title, although the preview shows it as a link.
 * - Labels are display text: hard breaks become spaces, raw HTML tags are
 *   dropped and images contribute their alt text.
 * - Only a literal, valid source destination binds. Rewrites that must keep
 *   links, such as the editor's Format command, check `sameLinkOccurrences`
 *   and refuse output that adds, drops or retargets a link.
 *
 * Brackets win over automatic links: the `start`..`end` range of every
 * occurrence, bound or unbound, is note-link territory. Preview, Split and
 * editor modifier-click should suppress external navigation inside those
 * ranges, even where GFM autolinks a URL or email inside `[[…]]`, and offer
 * the note picker instead. URLs and emails outside every range keep normal
 * behavior, and a URL that starts before `[[` keeps its whole path (no
 * occurrence is reported inside it). `malformed` ranges are internal too and
 * must never reach an external opener.
 */
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmAutolinkLiteralFromMarkdown } from "mdast-util-gfm-autolink-literal";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfm } from "micromark-extension-gfm";
import { decodeString } from "micromark-util-decode-string";

/** Increment whenever parse results can change for the same input. */
export const NOTE_LINK_PARSER_VERSION = 1;

/** URL prefix of a bound note link. */
export const NOTE_LINK_PREFIX = "inkleaf:note/";

export type NoteLinkKind = "bound" | "unbound";

export interface NoteLinkOccurrence {
  /** Zero-based position among the occurrences of this document. */
  ordinal: number;
  kind: NoteLinkKind;
  /** Source range of the whole token, `[[…]]` or `[…](…)`. */
  start: number;
  end: number;
  /**
   * Display label for storage and lists: escapes and character references
   * decoded, each run of spaces, tabs and line breaks collapsed to one
   * space, then trimmed. The authored source is `labelStart`..`labelEnd`.
   */
  label: string;
  /** Raw source range of the label between the brackets. */
  labelStart: number;
  labelEnd: number;
  /** Lowercase 24-hex ObjectId for bound links, otherwise null. */
  targetId: string | null;
  /** Source range of the ID inside the destination, otherwise null. */
  targetStart: number | null;
  targetEnd: number | null;
}

export type MalformedNoteLinkReason =
  | "invalid-target"
  | "autolink"
  | "reference"
  | "definition";

/**
 * An `inkleaf:` destination that does not form a valid bound link. It stays
 * readable Markdown and is never reported as an occurrence, but renderers
 * need it so they never hand an internal URL to an external opener.
 */
export interface MalformedNoteLink {
  reason: MalformedNoteLinkReason;
  start: number;
  end: number;
  url: string;
  /**
   * Visible link text, normalized like an occurrence label. Empty for
   * autolinks and definitions, which have none.
   */
  label: string;
  /** Source range of the label between its brackets, or null without one. */
  labelStart: number | null;
  labelEnd: number | null;
}

export interface NoteLinkScan {
  occurrences: NoteLinkOccurrence[];
  malformed: MalformedNoteLink[];
}

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const INTERNAL_SCHEME = /^\s*inkleaf:/i;
// Nodes whose content Markdown already treats as literal or as another
// destination. Their descendants never contain note links.
const LITERAL_NODES = new Set([
  "code",
  "inlineCode",
  "html",
  "image",
  "imageReference",
  "footnoteReference",
  "yaml",
  "toml",
  "math",
  "inlineMath",
]);

export function isObjectIdHex(value: string): boolean {
  return OBJECT_ID.test(value);
}

/** True for any `inkleaf:` URL, valid or not. Never open these externally. */
export function isInternalNoteUrl(url: string): boolean {
  return INTERNAL_SCHEME.test(url);
}

/** Returns the lowercase target ID of a valid note URL, otherwise null. */
export function parseNoteUrl(url: string): string | null {
  if (!url.startsWith(NOTE_LINK_PREFIX)) return null;
  const id = url.slice(NOTE_LINK_PREFIX.length);
  return isObjectIdHex(id) ? id.toLowerCase() : null;
}

export function formatNoteUrl(id: string): string {
  if (!isObjectIdHex(id)) throw new TypeError(`Invalid note ID: ${id}`);
  return NOTE_LINK_PREFIX + id.toLowerCase();
}

interface Point {
  offset?: number;
}
interface MdNode {
  type: string;
  url?: string;
  value?: string;
  alt?: string | null;
  children?: MdNode[];
  position?: { start: Point; end: Point };
}

// GFM as in remark-gfm, minus one step. The autolink-literal *transform*
// re-splits text after parsing into nodes without source positions (for
// example `"www.example.com"`), which would hide every reference in that
// text. Autolink literals that micromark tokenizes still become positioned
// link nodes. `transformedUrlRanges` runs the same transform on each text
// value separately to find the URLs it would link.
const { transforms: autolinkTransforms, ...autolinkLiteralRest } =
  gfmAutolinkLiteralFromMarkdown();
const autolinkLiteral = { ...autolinkLiteralRest, transforms: [] };
const autolinkTransform = autolinkTransforms![0] as unknown as (tree: MdNode) => void;

function mdastExtensions() {
  return [
    autolinkLiteral,
    gfmFootnoteFromMarkdown(),
    gfmStrikethroughFromMarkdown(),
    gfmTableFromMarkdown(),
    gfmTaskListItemFromMarkdown(),
  ];
}

function parseTree(markdown: string): MdNode {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: mdastExtensions(),
  }) as MdNode;
}

/**
 * The exact syntax configuration this parser uses, for renderers that must
 * agree with it, such as the preview's remark pipeline. It is GFM as in
 * remark-gfm except that the autolink-literal transform is returned
 * separately: run `autolinkTransform(tree)` after handling note links, so
 * every text node still has a source position while note-link ranges are
 * mapped, and URLs inside `[[…]]` are never linked.
 */
export function noteLinkSyntax() {
  return {
    micromarkExtensions: [gfm()],
    fromMarkdownExtensions: mdastExtensions(),
    autolinkTransform: autolinkTransform as (tree: unknown) => void,
  };
}

/**
 * Maps the source range `from`..`to` of one text node to indexes in its
 * decoded `value`: `map[offset - from]` is the value index of that source
 * offset, and `map[to - from] === value.length`. The value drops escapes,
 * decodes character references and omits container prefixes. Null when the
 * two cannot be aligned, in which case callers must not split the node.
 */
export function textValueOffsets(
  source: string,
  from: number,
  to: number,
  value: string,
): Int32Array | null {
  return sourceToValue(source, from, to, value);
}

/**
 * Collapses every run of spaces, tabs and line breaks to one space and
 * trims, as stored and listed. Prettier collapses label whitespace the same
 * way, so formatting never changes a display label.
 */
export function normalizeLabel(label: string): string {
  return label.replace(/[ \t\r\n]+/g, " ").trim();
}

/** Scans Markdown for note links and malformed internal destinations. */
export function scanNoteLinks(markdown: string): NoteLinkScan {
  // Parse the original string so a second byte order mark stays content,
  // as in the preview.
  return scanNoteLinkTree(markdown, parseTree(markdown));
}

/**
 * The same scan over a tree already parsed from `markdown` with
 * `noteLinkSyntax()` (before its autolink transform and before any other
 * change), such as the tree a remark pipeline builds. Results are identical
 * to `scanNoteLinks(markdown)` and the tree is not modified.
 */
export function scanNoteLinkTree(markdown: string, root: unknown): NoteLinkScan {
  // micromark drops one leading byte order mark from its offsets.
  const bom = markdown.charCodeAt(0) === 0xfeff ? 1 : 0;
  const source = bom ? markdown.slice(1) : markdown;
  const occurrences: Omit<NoteLinkOccurrence, "ordinal">[] = [];
  const malformed: MalformedNoteLink[] = [];

  const visit = (node: MdNode) => {
    if (LITERAL_NODES.has(node.type)) return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === "text") {
      if (start !== undefined && end !== undefined)
        scanTitleReferences(source, start, end, node.value ?? "", occurrences);
      return;
    }
    if (node.type === "link" || node.type === "definition") {
      if (start === undefined || end === undefined) return;
      const url = node.url ?? "";
      if (!isInternalNoteUrl(url)) return;
      if (node.type === "definition") {
        malformed.push({ reason: "definition", start, end, url, ...NO_LABEL });
        return;
      }
      const bound = readBoundLink(source, node, start, end);
      if (typeof bound === "string") {
        malformed.push({
          reason: bound,
          start,
          end,
          url,
          ...(bound === "autolink"
            ? NO_LABEL
            : malformedLabel(source, node, start, end, "](")),
        });
      } else {
        occurrences.push(bound);
      }
      return;
    }
    // Reference-style links are external links or, through an internal
    // definition, reported below. Their labels stay literal.
    if (node.type === "linkReference") return;
    for (const child of node.children ?? []) visit(child);
  };
  const tree = root as MdNode;
  visit(tree);

  // Reference-style links resolve through definitions. Report their uses so
  // a renderer can treat every resolved internal URL as internal.
  if (malformed.some((m) => m.reason === "definition")) {
    collectInternalReferences(source, tree, malformed);
  }

  occurrences.sort((a, b) => a.start - b.start);
  malformed.sort((a, b) => a.start - b.start);
  return {
    occurrences: occurrences.map((occurrence, ordinal) =>
      shift({ ordinal, ...occurrence }, bom),
    ),
    malformed: malformed.map((m) => shift(m, bom)),
  };
}

/** Ordered bound and unbound note-link occurrences. */
export function parseNoteLinks(markdown: string): NoteLinkOccurrence[] {
  return scanNoteLinks(markdown).occurrences;
}

/**
 * True when two versions of a document contain the same note links in the
 * same order: kind, display label and target, with repetitions. Offsets and
 * the surrounding text may change. Guards rewrites that must not change
 * links, such as formatting.
 */
export function sameLinkOccurrences(before: string, after: string): boolean {
  if (before === after) return true;
  // Every occurrence needs a literal `[[` or `inkleaf:note/` in the source.
  // Skip parsing large documents that cannot contain either.
  if (!mayContainNoteLinks(before) && !mayContainNoteLinks(after)) return true;
  const a = parseNoteLinks(before);
  const b = parseNoteLinks(after);
  return (
    a.length === b.length &&
    a.every(
      (o, i) =>
        o.kind === b[i].kind && o.label === b[i].label && o.targetId === b[i].targetId,
    )
  );
}

// micromark is superlinear in the inline content of one paragraph. Measured
// on an M-series Mac: a 0.5 MB paragraph dense with brackets or emphasis
// takes 1.5-3 s, 1 MB about 13 s, so roughly 2 MB would exceed the parse
// timeout. Plain text without inline syntax parses quickly at any size, but
// a single paragraph that large is not worth the risk. Bodies with no
// paragraph over this bound are parsed; the timeout still applies.
export const MAX_PARAGRAPH_UNITS = 2_000_000;

/** True when one blank-line-separated block exceeds MAX_PARAGRAPH_UNITS. */
export function exceedsParseBound(markdown: string): boolean {
  if (markdown.length <= MAX_PARAGRAPH_UNITS) return false;
  const blankLine = /\n[ \t]*\r?\n/g;
  let start = 0;
  for (let match; (match = blankLine.exec(markdown));) {
    if (match.index - start > MAX_PARAGRAPH_UNITS) return true;
    start = match.index + match[0].length;
  }
  return markdown.length - start > MAX_PARAGRAPH_UNITS;
}

/**
 * Heap for a process that parses one body of up to 8 MiB, in MB. Prose needs
 * at most 512 MB and most notes far less, but memory grows with the number
 * of blocks, not bytes, so only a dense body reaches this.
 */
export const PARSE_HEAP_MB = 4096;

/**
 * Heap that `scanNoteLinks` needs per block, in KB: about 10% below the least
 * measured on Node 26 and arm64 at 512 MB and 4 GB. Other blocks and inline
 * content count as nothing. Exported for tests.
 */
export const PARSE_COST_KB = {
  paragraph: 6.5,
  /** Plus its content. */
  listItem: 3.5,
  heading: 4.5,
  emptyHeading: 1,
  /** Plus its cells. */
  tableRow: 0.4,
  cell: 4.5,
  emptyCell: 1,
} as const;

// The densest blocks take about 1.6 million characters to reach the heap.
const DENSE_MIN_UNITS = 1_000_000;

// Only this much of a line is looked at: a longer one can overflow the stack
// of a regular expression, and blocks start well before.
const MAX_LINE_UNITS = 10_000;

const BLANK = /^[ \t]*$/;
const INDENTED = /^(?: {4}| {0,3}\t)/;
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const LIST_MARKER = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])(?=[ \t]|$)/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]+(.*))?$/;
const DEFINITION = /^ {0,3}\[[^\]]*\]:/;
const DELIMITER_ROW = /^[ \t|:-]+$/;

const HTML_NAMES =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
// Any other complete tag, alone on its line. It can't interrupt a paragraph.
const HTML_TAG =
  /^ {0,3}<(?:\/[a-z][a-z0-9-]*[ \t]*|[a-z][a-z0-9-]*(?:[ \t]+[a-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?)>[ \t]*$/i;

// How an HTML block that starts on this line ends, by CommonMark's seven
// start conditions. The last two end at a blank line.
const HTML_BLOCKS: Array<[start: RegExp, end: RegExp]> = [
  [/^ {0,3}<(?:pre|script|style|textarea)(?=[\s>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![a-z]/i, />/],
  [new RegExp(`^ {0,3}</?(?:${HTML_NAMES})(?=[ \\t]|/?>|$)`, "i"), BLANK],
  [HTML_TAG, BLANK],
];

// A line that can't continue a paragraph from a list item it isn't in.
const STARTS_BLOCK =
  /^ {0,3}(?:[-+*][ \t]+\S|1[.)][ \t]+\S|>|#{1,6}(?:[ \t]|$)|`{3,}[^`]*$|~{3}|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/i;

function startsBlock(line: string): boolean {
  return STARTS_BLOCK.test(line) || HTML_BLOCKS.some(([start]) => start.test(line));
}

/** Replaces the tabs that indent a line starting at `column`. */
function expandIndent(line: string, column: number): string {
  const space = /^[ \t]*/.exec(line)![0];
  if (!space.includes("\t")) return line;
  let width = 0;
  for (const char of space) width += char === "\t" ? 4 - ((column + width) % 4) : 1;
  return " ".repeat(width) + line.slice(space.length);
}

function indentOf(line: string): number {
  return /^[ \t]*/.exec(line)![0].length;
}

function tableCells(line: string): string[] {
  const row = line.replace(/\\[\\|]/g, "x").trim();
  if (row === "|") return [];
  return row
    .replace(/^\||\|$/g, "")
    .split("|");
}

function rowKb(cells: string[], columns: number): number {
  let kb = PARSE_COST_KB.tableRow;
  for (let i = 0; i < Math.min(cells.length, columns); i++)
    kb += BLANK.test(cells[i]) ? PARSE_COST_KB.emptyCell : PARSE_COST_KB.cell;
  return kb;
}

/**
 * A low estimate, in KB, of the heap `scanNoteLinks` needs for the blocks of
 * a body, without parsing it. It counts nothing in block quotes, code and
 * HTML. A few odd mixtures of blocks, such as a lone tag inside a paragraph
 * above a table, can still count for more than the parser makes of them.
 */
export function estimateParseKb(markdown: string): number {
  let source = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
  if (/\r(?!\n)/.test(source)) source = source.replace(/\r\n?/g, "\n");
  let kb = 0;
  let blank = true; // The previous line was blank.
  let listed = false; // The previous line started a list item.
  let paragraph = false; // In a paragraph that was counted.
  let header = ""; // The previous line, if it can be a table's header.
  let columns = 0; // In a table with this many columns.
  let indent = 0; // Of that table.
  let fence = "";
  let html: RegExp | null = null;
  let items: number[] = []; // Content columns of the open list items.
  let depth = 0; // List items around the open fence or HTML block.
  let text = false; // The previous line was paragraph text.
  let prose = false; // That text was outside a block quote.
  let code = false; // The last line with text was indented code.
  let emptyItem = false; // The previous line was a list item with no content.

  for (let from = 0; from < source.length; ) {
    let to = source.indexOf("\n", from);
    if (to < 0) to = source.length;
    let line = source.slice(from, Math.min(to, from + MAX_LINE_UNITS));
    if (line.endsWith("\r")) line = line.slice(0, -1);
    from = to + 1;

    // Leave the list items that this line isn't indented enough for. They
    // take an open fence or HTML block with them.
    const wasText: boolean = text;
    text = false;
    const afterCode: boolean = code;
    code = false;
    const wasProse: boolean = prose;
    prose = false;
    let lazy = false;
    let left = false;
    if (!BLANK.test(line)) {
      if (items.length) {
        line = expandIndent(line, 0);
        const indent = indentOf(line);
        const top = items[items.length - 1];
        lazy = wasText && top > indent && !startsBlock(line);
        if (!lazy) while (items.length && items[items.length - 1] > indent) items.pop();
        left = top !== items[items.length - 1];
        if (items.length < depth) {
          fence = "";
          html = null;
          depth = 0;
          blank = true;
        }
        line = line.slice(Math.min(indent, items[items.length - 1] ?? 0));
      }
    } else if (emptyItem) items.pop();
    emptyItem = false;

    if (fence) {
      const close = FENCE.exec(line);
      if (close?.[1].startsWith(fence) && BLANK.test(line.slice(close[0].length))) {
        fence = "";
        depth = 0;
      }
      continue;
    }
    if (html) {
      if (!html.test(line)) continue;
      const atBlank = html === BLANK;
      html = null;
      depth = 0;
      if (!atBlank) {
        blank = true;
        continue;
      }
    }
    const wasBlank = blank;
    const wasListed = listed;
    const wasParagraph: boolean = paragraph;
    const above = header;
    const table: number = left ? 0 : columns;
    blank = listed = paragraph = false;
    header = "";
    columns = 0;
    if (BLANK.test(line)) {
      blank = true;
      code = afterCode;
      continue;
    }
    if (wasParagraph && !lazy && UNDERLINE.test(line)) {
      kb += PARSE_COST_KB.heading - PARSE_COST_KB.paragraph;
      blank = true;
      continue;
    }
    if (RULE.test(line)) {
      blank = true;
      continue;
    }

    // Peel list markers, then look at what the innermost item starts with.
    let starts = wasBlank;
    let column = items[items.length - 1] ?? 0;
    for (let level = 0; level < 16 && !RULE.test(line); level++) {
      const marker = LIST_MARKER.exec(line);
      if (!marker) break;
      const rest = line.slice(marker[0].length);
      if (afterCode && marker[1] && Number(marker[1]) !== 1) break;
      // An empty item, or a number other than 1, can't interrupt a paragraph.
      if (!starts && !wasListed && !table && (BLANK.test(rest) || (marker[1] && Number(marker[1]) !== 1))) break;
      kb += PARSE_COST_KB.listItem;
      listed = starts = true;
      column += marker[0].length;
      const content = expandIndent(rest, column);
      const spaces = indentOf(content);
      // More than four columns of space start indented code.
      const indented = spaces > 4;
      column += indented || BLANK.test(rest) ? 1 : spaces;
      items.push(column);
      emptyItem = BLANK.test(rest);
      line = indented ? "" : content.slice(spaces);
      if (indented || emptyItem) break;
    }
    if (listed && BLANK.test(line)) continue;

    const open = FENCE.exec(line);
    if (open) {
      fence = open[1];
      depth = items.length;
      blank = true;
      continue;
    }
    const block: (typeof HTML_BLOCKS)[number] | undefined = HTML_BLOCKS.find(
      ([start]) => start.test(line) && !(start === HTML_TAG && wasProse && !left),
    );
    if (block) {
      if (block[1] === BLANK || !block[1].test(line.replace(/^ *<(?:!--|\?|!)/, ""))) {
        html = block[1];
        depth = items.length;
      } else blank = true;
      continue;
    }
    if (/^ {0,3}>/.test(line) || INDENTED.test(line)) {
      code = !wasText && INDENTED.test(line);
      text = wasText || !INDENTED.test(line);
      paragraph = wasParagraph && INDENTED.test(line);
      prose = wasProse && INDENTED.test(line);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const empty = !heading[1] || /^#*[ \t]*$/.test(heading[1]);
      kb += empty ? PARSE_COST_KB.emptyHeading : PARSE_COST_KB.heading;
      if (!listed) blank = true;
      continue;
    }
    const spaces = indentOf(line);
    if (table && spaces >= indent && !listed) {
      kb += rowKb(tableCells(line), table);
      columns = table;
      continue;
    }
    if (above && !listed && !lazy && line.includes("|") && line.includes("-") && DELIMITER_ROW.test(line)) {
      const cells = tableCells(line);
      const names = tableCells(above);
      if (names.length === cells.length && cells.every((c) => /^[ \t]*:?-+:?[ \t]*$/.test(c))) {
        kb += rowKb(names, names.length) - PARSE_COST_KB.paragraph;
        columns = names.length;
        indent = indentOf(above);
        continue;
      }
    }
    prose = !wasText || wasProse;
    text = true;
    if (starts && !DEFINITION.test(line)) {
      kb += PARSE_COST_KB.paragraph;
      paragraph = true;
      header = line;
    } else paragraph = wasParagraph;
  }
  return kb;
}

/**
 * True when a body has so many blocks that parsing it would run out of heap.
 * The estimate is low: bodies slightly over the limit, or dense with inline
 * formatting, still pass and fail in the parser instead.
 */
export function exceedsParseMemory(markdown: string, heapMb = PARSE_HEAP_MB): boolean {
  return (
    markdown.length >= (DENSE_MIN_UNITS * heapMb) / PARSE_HEAP_MB &&
    estimateParseKb(markdown) > heapMb * 1024
  );
}

/**
 * False only when the document cannot contain a bound link: a binding needs
 * the literal, lowercase `inkleaf:note/` prefix in its source. Imports use it
 * to skip parsing bodies whose links need no ID remapping.
 */
export function mayContainBoundNoteLinks(markdown: string): boolean {
  return markdown.includes(NOTE_LINK_PREFIX);
}

/**
 * False only when the document cannot contain an occurrence: every one needs
 * a literal `[[` or `inkleaf:note/`. Lets indexers skip parsing most notes.
 */
export function mayContainNoteLinks(markdown: string): boolean {
  return markdown.includes("[[") || markdown.includes(NOTE_LINK_PREFIX);
}

/**
 * False only when `scanNoteLinks` cannot report an occurrence or a malformed
 * internal destination. A malformed destination may use any letter case or
 * spell the scheme with character references, so any `inkleaf` or `&` with
 * a reference shape keeps the document in.
 */
export function mayContainNoteLinkSyntax(markdown: string): boolean {
  return (
    mayContainNoteLinks(markdown) ||
    /inkleaf/i.test(markdown) ||
    /&(?:#|[a-z])/i.test(markdown)
  );
}

function shift<T extends { start: number; end: number }>(value: T, by: number): T {
  if (!by) return value;
  const out: Record<string, unknown> = { ...value };
  for (const key of [
    "start",
    "end",
    "labelStart",
    "labelEnd",
    "targetStart",
    "targetEnd",
  ]) {
    if (typeof out[key] === "number") out[key] = (out[key] as number) + by;
  }
  return out as T;
}

function collectInternalReferences(
  source: string,
  tree: MdNode,
  malformed: MalformedNoteLink[],
) {
  const definitions = new Map<string, string>();
  const walk = (node: MdNode, fn: (node: MdNode) => void) => {
    fn(node);
    if (!LITERAL_NODES.has(node.type))
      for (const child of node.children ?? []) walk(child, fn);
  };
  walk(tree, (node) => {
    const n = node as MdNode & { identifier?: string };
    if (n.type === "definition" && n.identifier && !definitions.has(n.identifier))
      definitions.set(n.identifier, n.url ?? "");
  });
  walk(tree, (node) => {
    const n = node as MdNode & { identifier?: string };
    if (n.type !== "linkReference" || !n.identifier) return;
    const url = definitions.get(n.identifier);
    const start = n.position?.start.offset;
    const end = n.position?.end.offset;
    if (url !== undefined && isInternalNoteUrl(url) && start !== undefined && end !== undefined)
      malformed.push({
        reason: "reference",
        start,
        end,
        url,
        ...malformedLabel(source, n, start, end, "]"),
      });
  });
}

const NO_LABEL = { label: "", labelStart: null, labelEnd: null } as const;

/**
 * The label of a malformed link or reference, located like `readBoundLink`:
 * from the node's children, closed by the first `close` after the last
 * child. Never derived from raw text past the label, so a destination or
 * title can never leak into it.
 */
function malformedLabel(
  source: string,
  node: MdNode,
  start: number,
  end: number,
  close: "](" | "]",
): Pick<MalformedNoteLink, "label" | "labelStart" | "labelEnd"> {
  if (source[start] !== "[") return NO_LABEL;
  const children = node.children ?? [];
  const contentEnd = children.length
    ? (children[children.length - 1].position?.end.offset ?? start + 1)
    : start + 1;
  const labelEnd = source.indexOf(close, contentEnd);
  if (labelEnd < 0 || labelEnd >= end) return NO_LABEL;
  return {
    label: normalizeLabel(labelText(node)),
    labelStart: start + 1,
    labelEnd,
  };
}

function readBoundLink(
  source: string,
  node: MdNode,
  start: number,
  end: number,
): Omit<NoteLinkOccurrence, "ordinal"> | MalformedNoteLinkReason {
  if (source[start] !== "[") return "autolink";
  const children = node.children ?? [];
  const contentEnd = children.length
    ? (children[children.length - 1].position?.end.offset ?? start + 1)
    : start + 1;
  // Only whitespace and container prefixes (`>`, indentation) can follow
  // the last child, so the first `](` after it closes the label.
  const labelEnd = source.indexOf("](", contentEnd);
  if (labelEnd < 0 || labelEnd >= end) return "invalid-target";

  // The destination may follow on the next line, behind a container
  // prefix, and may be wrapped in angle brackets.
  const targetStart =
    source.indexOf(NOTE_LINK_PREFIX, labelEnd + 2) + NOTE_LINK_PREFIX.length;
  if (targetStart < NOTE_LINK_PREFIX.length || targetStart >= end) return "invalid-target";
  const between = source.slice(labelEnd + 2, targetStart - NOTE_LINK_PREFIX.length);
  if (!/^[ \t\r\n>]*<?$/.test(between)) return "invalid-target";
  const angled = between.endsWith("<");
  const targetEnd = targetStart + 24;
  const id = source.slice(targetStart, targetEnd);
  if (!isObjectIdHex(id)) return "invalid-target";
  const after = source[targetEnd];
  if (angled ? after !== ">" : !(after === ")" || /\s/.test(after ?? "")))
    return "invalid-target";
  // The decoded URL must agree with the literal source, so an encoded or
  // escaped destination is never silently treated as bound.
  if (node.url !== NOTE_LINK_PREFIX + id) return "invalid-target";
  if (targetEnd >= end) return "invalid-target";

  return {
    kind: "bound",
    start,
    end,
    label: normalizeLabel(labelText(node)),
    labelStart: start + 1,
    labelEnd,
    targetId: id.toLowerCase(),
    targetStart,
    targetEnd,
  };
}

/**
 * Visible text of a link label as the preview shows it: hard breaks become
 * spaces, raw HTML tags disappear and images contribute their alt text.
 */
function labelText(node: MdNode): string {
  if (node.type === "break") return " ";
  if (node.type === "html") return "";
  if (node.type === "image") return node.alt ?? "";
  if (typeof node.value === "string") return node.value;
  return (node.children ?? []).map(labelText).join("");
}

/**
 * Value ranges that the GFM autolink-literal transform turns into links in
 * one text node, from running that transform on the value alone. The
 * transform only ever sees one text node at a time, so this is exact.
 */
function transformedUrlRanges(value: string): [number, number][] {
  const paragraph: MdNode = { type: "paragraph", children: [{ type: "text", value }] };
  autolinkTransform({ type: "root", children: [paragraph] });
  const ranges: [number, number][] = [];
  let offset = 0;
  for (const child of paragraph.children ?? []) {
    const length = labelText(child).length;
    if (child.type === "link") ranges.push([offset, offset + length]);
    offset += length;
  }
  // The pieces must reassemble the value. Otherwise report the whole value
  // as linked so no reference inside a possible URL is ever bound.
  return offset === value.length ? ranges : ranges.length ? [[0, value.length]] : [];
}

const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
const CHARACTER_REFERENCE = /&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/y;

/**
 * Maps source offsets of one text node to indexes in its decoded value.
 * The value drops escapes, decodes references and omits container prefixes
 * and indentation after line endings. Returns null if they do not align.
 */
function sourceToValue(source: string, from: number, to: number, value: string) {
  const map = new Int32Array(to - from + 1);
  let i = from;
  let j = 0;
  while (i < to) {
    if (source[i] === "\\" && i + 1 < to && ASCII_PUNCTUATION.test(source[i + 1]) && value[j] === source[i + 1]) {
      map[i - from] = map[i + 1 - from] = j;
      i += 2;
      j++;
      continue;
    }
    if (source[i] === "&") {
      CHARACTER_REFERENCE.lastIndex = i;
      const match = CHARACTER_REFERENCE.exec(source);
      if (match && match.index + match[0].length <= to) {
        const decoded = decodeString(match[0]);
        if (decoded !== match[0] && value.startsWith(decoded, j)) {
          for (let k = 0; k < match[0].length; k++) map[i + k - from] = j;
          i += match[0].length;
          j += decoded.length;
          continue;
        }
      }
    }
    map[i - from] = j;
    if (source[i] === value[j]) j++;
    i++;
  }
  map[to - from] = j;
  return j === value.length ? map : null;
}

/**
 * Finds `[[…]]` in the source range of one text node. A text node covers
 * literal characters, escapes and character references, so scanning its raw
 * source honors backslash escapes and ignores `&#91;`-style brackets.
 * References never span a line, a bracket or another inline node.
 */
function scanTitleReferences(
  source: string,
  from: number,
  to: number,
  value: string,
  out: Omit<NoteLinkOccurrence, "ordinal">[],
) {
  // A reference whose `[[` lies inside a URL that the preview links is part
  // of that URL. A URL that starts inside the brackets is part of a title.
  let insideUrl: ((offset: number) => boolean) | undefined;
  const isInsideUrl = (offset: number) => {
    if (!insideUrl) {
      const ranges = transformedUrlRanges(value);
      const map = ranges.length ? sourceToValue(source, from, to, value) : null;
      insideUrl = !ranges.length
        ? () => false
        : (at) => {
            // Without an alignment, stay on the safe side: no binding.
            if (!map) return true;
            const index = map[at - from];
            return ranges.some(([s, e]) => index >= s && index < e);
          };
    }
    return insideUrl(offset);
  };
  for (let i = from; i < to - 1; i++) {
    const c = source[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c !== "[" || source[i + 1] !== "[") continue;
    // `![[…]]` is an embed in other editors. Leave it literal, unless the
    // `!` itself is escaped (the escape loop above skips that `!`).
    if (i > from && source[i - 1] === "!" && !escapedAt(source, from, i - 1)) continue;
    if (isInsideUrl(i)) continue;
    let j = i + 2;
    let closed = false;
    while (j < to) {
      const d = source[j];
      if (d === "\\" && j + 1 < to && source[j + 1] !== "\n" && source[j + 1] !== "\r") {
        j += 2;
        continue;
      }
      if (d === "]") {
        closed = j + 1 < to && source[j + 1] === "]";
        break;
      }
      if (d === "[" || d === "\n" || d === "\r") break;
      j++;
    }
    if (!closed) continue;
    const label = normalizeLabel(decodeString(source.slice(i + 2, j)));
    if (!label) continue;
    out.push({
      kind: "unbound",
      start: i,
      end: j + 2,
      label,
      labelStart: i + 2,
      labelEnd: j,
      targetId: null,
      targetStart: null,
      targetEnd: null,
    });
    i = j + 1;
  }
}

/** True when the character at `index` is escaped by an odd backslash run. */
function escapedAt(source: string, from: number, index: number): boolean {
  let count = 0;
  for (let k = index - 1; k >= from && source[k] === "\\"; k--) count++;
  return count % 2 === 1;
}

// ---------------------------------------------------------------------------
// Serialization

/**
 * Escapes text so it renders literally inside a link label or `[[…]]`.
 * Line breaks collapse to one space, as in `normalizeLabel`, because
 * neither form spans lines. Parsing the result yields `normalizeLabel(label)`.
 */
export function escapeLinkLabel(label: string): string {
  return label
    .replace(/[ \t]*(?:\r\n|\r|\n)[ \t]*/g, " ")
    .replace(/[\\[\]*_`<>|~!]/g, "\\$&")
    .replace(/&(?=#?[0-9A-Za-z]+;)/g, "\\&")
    // `[^1]` would become a footnote call when `[^1]:` is defined.
    .replace(/^\^/, "\\^");
}

/** `[Label](inkleaf:note/<id>)` with an escaped label. */
export function serializeNoteLink(label: string, id: string): string {
  return `[${escapeLinkLabel(label)}](${formatNoteUrl(id)})`;
}

/** `[[Title]]` with an escaped title. Rejects blank titles. */
export function serializeTitleReference(title: string): string {
  if (!normalizeLabel(title)) throw new TypeError("A title reference needs a title");
  return `[[${escapeLinkLabel(title)}]]`;
}

// ---------------------------------------------------------------------------
// Range replacement

export interface RangeReplacement {
  start: number;
  end: number;
  text: string;
  /** When given, the current source of the range must equal this value. */
  expected?: string;
}

export class RangeReplacementError extends Error {}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number) {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Applies non-overlapping replacements from right to left so earlier offsets
 * stay valid. Every range is validated against the source before any change:
 * integer bounds, no split surrogate pair, no overlap, matching `expected`.
 */
export function applyRangeReplacements(
  source: string,
  replacements: readonly RangeReplacement[],
): string {
  const sorted = [...replacements].sort((a, b) => b.start - a.start || b.end - a.end);
  let previous: RangeReplacement | undefined;
  for (const r of sorted) {
    if (
      !Number.isInteger(r.start) ||
      !Number.isInteger(r.end) ||
      r.start < 0 ||
      r.end < r.start ||
      r.end > source.length
    )
      throw new RangeReplacementError(`Invalid range ${r.start}-${r.end}`);
    for (const edge of [r.start, r.end]) {
      if (
        edge > 0 &&
        edge < source.length &&
        isHighSurrogate(source.charCodeAt(edge - 1)) &&
        isLowSurrogate(source.charCodeAt(edge))
      )
        throw new RangeReplacementError(`Range ${r.start}-${r.end} splits a character`);
    }
    // Ranges may touch but not overlap. Two insertions at one point would
    // have an ambiguous order.
    if (
      previous &&
      (r.end > previous.start ||
        (r.start === r.end && previous.start === previous.end && r.start === previous.start))
    )
      throw new RangeReplacementError(`Range ${r.start}-${r.end} overlaps another`);
    if (r.expected !== undefined && source.slice(r.start, r.end) !== r.expected)
      throw new RangeReplacementError(`Range ${r.start}-${r.end} no longer matches`);
    previous = r;
  }
  // Validated right to left; assemble left to right in one pass.
  const parts: string[] = [];
  let cursor = 0;
  for (let k = sorted.length - 1; k >= 0; k--) {
    const r = sorted[k];
    parts.push(source.slice(cursor, r.start), r.text);
    cursor = r.end;
  }
  parts.push(source.slice(cursor));
  return parts.join("");
}

/**
 * Rewrites bound destinations through an ID map, leaving labels, unmapped
 * links, code and every other byte unchanged.
 */
export function remapNoteLinkTargets(
  markdown: string,
  map: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string {
  const lookup = (id: string) =>
    map instanceof Map ? map.get(id) : (map as Record<string, string>)[id];
  const replacements: RangeReplacement[] = [];
  for (const o of parseNoteLinks(markdown)) {
    if (o.kind !== "bound" || o.targetId === null) continue;
    const next = lookup(o.targetId);
    if (next === undefined) continue;
    if (!isObjectIdHex(next)) throw new TypeError(`Invalid note ID: ${next}`);
    replacements.push({
      start: o.targetStart!,
      end: o.targetEnd!,
      expected: markdown.slice(o.targetStart!, o.targetEnd!),
      text: next.toLowerCase(),
    });
  }
  return applyRangeReplacements(markdown, replacements);
}

/**
 * Replaces every note-link occurrence with its display label and every
 * malformed internal destination with its label, or nothing when it has
 * none, so generated IDs and `inkleaf:` URLs never leave the app as text.
 * Code, external links and every other byte stay unchanged. Used to prepare
 * text for embeddings and search snippets.
 */
export function projectNoteLinks(markdown: string): string {
  if (!mayContainNoteLinkSyntax(markdown)) return markdown;
  return projectScannedLinks(markdown, scanNoteLinks(markdown));
}

/**
 * `projectNoteLinks` from a scan of the same text, for callers that already
 * have one. Only ranges and labels are read.
 */
export function projectScannedLinks(
  markdown: string,
  scan: {
    occurrences: readonly { start: number; end: number; label: string }[];
    malformed: readonly { start: number; end: number; label: string }[];
  },
): string {
  const replacements: RangeReplacement[] = [
    ...scan.occurrences.map((o) => ({ start: o.start, end: o.end, text: o.label })),
    ...scan.malformed.map((m) => ({ start: m.start, end: m.end, text: m.label })),
  ];
  // Malformed reference uses can sit inside nothing else, and occurrences
  // never overlap malformed ranges, but drop any overlap defensively.
  replacements.sort((a, b) => a.start - b.start || a.end - b.end);
  const kept: RangeReplacement[] = [];
  for (const r of replacements)
    if (!kept.length || r.start >= kept[kept.length - 1].end) kept.push(r);
  return applyRangeReplacements(markdown, kept);
}

/** Replaces one occurrence with a bound link after checking its source. */
export function bindOccurrence(
  markdown: string,
  occurrence: Pick<NoteLinkOccurrence, "start" | "end" | "label">,
  expectedSource: string,
  id: string,
): string {
  return applyRangeReplacements(markdown, [
    {
      start: occurrence.start,
      end: occurrence.end,
      expected: expectedSource,
      text: serializeNoteLink(occurrence.label, id),
    },
  ]);
}

// ---------------------------------------------------------------------------
// Title matching for suggestions. Nothing here binds a link.

/**
 * Trim, collapse runs of spaces, tabs and line breaks to one space (as in
 * labels), NFC, then a locale-independent approximation of full case folding:
 * lower, upper, lower. `ẞ`, `ß` and `SS` all become `ss`, and the result is
 * idempotent. Keep the original title for display.
 */
export function normalizeTitle(title: string): string {
  return title
    .trim()
    .replace(/[ \t\r\n]+/g, " ")
    .normalize("NFC")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .normalize("NFC");
}

export interface TitleMatch<T> {
  /** `none`, one `unique` candidate, or an `ambiguous` collision. */
  status: "none" | "unique" | "ambiguous";
  matches: T[];
}

/**
 * Notes whose normalized title equals the query, in input order. A unique
 * match is still only a suggestion that the author must confirm.
 */
export function matchTitle<T extends { title: string }>(
  query: string,
  notes: readonly T[],
): TitleMatch<T> {
  const key = normalizeTitle(query);
  const matches = key ? notes.filter((n) => normalizeTitle(n.title) === key) : [];
  return {
    status: matches.length === 0 ? "none" : matches.length === 1 ? "unique" : "ambiguous",
    matches,
  };
}

export function isAmbiguousTitle(
  query: string,
  notes: readonly { title: string }[],
): boolean {
  return matchTitle(query, notes).status === "ambiguous";
}
