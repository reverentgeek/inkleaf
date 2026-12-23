// @ts-check
// Split Markdown into top-level chunks that render identically on their own,
// so the preview can memoize unchanged chunks and React can yield between
// them while rendering a large draft.
//
// A real parse costs about a second on a 400 KB note, too slow to run per
// keystroke, so these rules are deliberately conservative. Anything they
// cannot reason about returns the whole note as one chunk, which renders
// exactly as before. Splitting happens only at a blank line, outside a code
// fence, followed by an unindented line that cannot continue a list.
// tests/markdown-blocks.test.mjs checks each rule against whole renders.

// Reference and footnote definitions can apply anywhere in the document.
const definition = "]:";
// Container prefixes: whitespace, block quotes and list markers.
const fenceLike = /^[\s>*+\-\d.)]*(`{3,}|~{3,})/;
const htmlLike = /^[\s>*+\-\d.)]*</;
const fenceOpen = /^(`{3,}|~{3,})(.*)$/;
const blank = /^[ \t]*\r?$/;
const listMarker = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r?$)/;

/** @param {string} source @returns {string[]} */
export function splitMarkdownBlocks(source) {
  // Lone CRs end lines too. Leave such notes whole rather than guess.
  if (source.includes(definition) || /\r(?!\n)/.test(source)) return [source];
  const lines = source.split("\n");
  for (const line of lines) {
    // HTML blocks follow their own end conditions, and fences inside
    // containers or with indentation end with their container.
    if (htmlLike.test(line)) return [source];
    const fence = fenceLike.exec(line);
    if (fence && !line.startsWith(fence[1]))
      return [source];
  }

  const blocks = [];
  let start = 0;
  // Never emit a chunk of blank lines only.
  let content = false;
  /** @type {{ char: string; length: number } | null} */
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    // CRLF notes keep their bytes. Only the comparisons ignore the CR.
    const line = lines[i].replace(/\r$/, "");
    const open = fenceOpen.exec(line);
    if (!blank.test(line)) content = true;
    if (fence) {
      if (
        open &&
        open[1][0] === fence.char &&
        open[1].length >= fence.length &&
        blank.test(open[2])
      )
        fence = null;
      continue;
    }
    if (open) {
      // A backtick fence's info string cannot contain a backtick.
      if (open[1][0] === "~" || !open[2].includes("`"))
        fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    if (!blank.test(line)) continue;
    const next = lines[i + 1];
    if (
      !content ||
      next === undefined ||
      blank.test(next) ||
      /^\s/.test(next) ||
      listMarker.test(next)
    )
      continue;
    blocks.push(lines.slice(start, i + 1).join("\n"));
    start = i + 1;
    content = false;
  }
  blocks.push(lines.slice(start).join("\n"));
  return blocks;
}

// Chunk groups. Every boundary between chunks is safe, so any run of
// adjacent chunks joined by line feeds renders like those chunks joined.
// Rendering ~8–16 KB groups instead of single paragraphs keeps per-render
// overhead off notes with hundreds of thousands of chunks.
//
// A group ends after a chunk whose own content selects it, once the group
// holds at least `min` characters, or at `max`. Boundaries depend only on
// nearby chunks, so an edit moves at most the boundaries around it and the
// groups after it keep their keys.
export const GROUP_MIN = 8 * 1024;
export const GROUP_MAX = 16 * 1024;

/** @param {string} chunk */
function selects(chunk) {
  let h = chunk.length;
  const n = Math.min(chunk.length, 16);
  for (let i = 0; i < n; i++) h = (h * 31 + chunk.charCodeAt(i)) | 0;
  for (let i = Math.max(n, chunk.length - 16); i < chunk.length; i++)
    h = (h * 31 + chunk.charCodeAt(i)) | 0;
  return (h & 3) === 0;
}

/**
 * @param {string[]} blocks chunks from splitMarkdownBlocks
 * @returns {string[]} groups whose line-feed join equals the chunks' join
 */
export function groupMarkdownBlocks(blocks, min = GROUP_MIN, max = GROUP_MAX) {
  /** @type {string[]} */
  const groups = [];
  /** @type {string[]} */
  let current = [];
  let size = 0;
  for (const block of blocks) {
    current.push(block);
    size += block.length + 1;
    if (size >= max || (size >= min && selects(block))) {
      groups.push(current.join("\n"));
      current = [];
      size = 0;
    }
  }
  if (current.length || !groups.length) groups.push(current.join("\n"));
  return groups;
}
