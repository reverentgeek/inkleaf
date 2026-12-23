// Builds Atlas-Search-shaped highlights without Atlas Search.
//
// $rankFusion sub-pipelines can't contain $project, and `$meta:
// "searchHighlights"` isn't available after the fusion stage — so hybrid search
// harvests real highlights from a parallel $search run and uses this for the
// leftovers (documents only the vector retriever surfaced, which by definition
// have no keyword hit to highlight). Same {value, type} segments the frontend
// already renders, so the UI can't tell which path produced them.
import { mayContainNoteLinkSyntax, projectNoteLinks } from "@inkleaf/note-links";
import type { SearchHighlight } from "../types/index.js";

// Characters around the matched window, mirroring the local FTS5 snippet width.
const CONTEXT = 90;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Highlight `query`'s terms inside `markdown`, centered on the first match.
 * Returns an empty array when nothing matches, letting callers fall back to a
 * plain excerpt.
 */
export function buildHighlight(
  markdown: string,
  query: string,
): SearchHighlight[] {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 2)
    .map(escapeRegExp);
  if (terms.length === 0 || !markdown) return [];

  const pattern = new RegExp(`(${terms.join("|")})`, "gi");
  const firstMatch = pattern.exec(markdown);
  if (!firstMatch) return [];
  pattern.lastIndex = 0;

  // Window the text around the first hit so long notes don't ship whole bodies.
  const start = Math.max(0, firstMatch.index - CONTEXT / 3);
  const window = markdown.slice(start, start + CONTEXT);

  const texts: SearchHighlight["texts"] = [];
  if (start > 0) texts.push({ value: "…", type: "text" });

  let cursor = 0;
  for (let m = pattern.exec(window); m !== null; m = pattern.exec(window)) {
    if (m.index > cursor) {
      texts.push({ value: window.slice(cursor, m.index), type: "text" });
    }
    texts.push({ value: m[0], type: "hit" });
    cursor = m.index + m[0].length;
  }
  if (cursor < window.length) {
    texts.push({ value: window.slice(cursor), type: "text" });
  }
  if (start + CONTEXT < markdown.length) {
    texts.push({ value: "…", type: "text" });
  }

  return [{ path: "markdown", texts }];
}

/**
 * Last-resort excerpt for vector-only hits whose text shares no terms with the
 * query — semantically relevant, literally nothing to mark.
 */
export function buildExcerpt(markdown: string): SearchHighlight[] {
  if (!markdown) return [];
  const value = markdown.slice(0, CONTEXT);
  return [
    {
      path: "markdown",
      texts: [
        {
          value: markdown.length > CONTEXT ? `${value}…` : value,
          type: "text",
        },
      ],
    },
  ];
}

// Source characters projected around the first hit for a rebuilt snippet.
const WINDOW = 4000;

/**
 * A snippet for `query` built from the note with its links projected to
 * their labels: a highlight around the first hit, or an excerpt. Used for
 * hits without an engine highlight (vector-only results), so a window never
 * starts or ends inside a link destination.
 */
export function linkSafeSnippet(markdown: string, query: string): SearchHighlight[] {
  if (!markdown) return [];
  if (!mayContainNoteLinkSyntax(markdown)) {
    const built = buildHighlight(markdown, query);
    return built.length > 0 ? built : buildExcerpt(markdown);
  }
  return projectedHighlight(markdown, query);
}

// The visible text of a highlight without the ellipses an engine adds.
function highlightText(h: SearchHighlight): string {
  return h.texts
    .map((t) => t.value)
    .join("")
    .replace(/^\s*…\s*/, "")
    .replace(/\s*…\s*$/, "")
    .trim();
}

/**
 * Keeps link syntax out of displayed snippets. SQLite FTS and Atlas Search
 * may highlight stored Markdown, where a note link is
 * `[Label](inkleaf:note/<id>)` and a window can start or end inside one.
 * For notes that may contain links, a markdown highlight is kept only when
 * its text appears verbatim in the body with links projected to labels;
 * otherwise it is rebuilt from that projected body. Ranking and every other
 * highlight are unchanged, and notes without link syntax keep their
 * engine's snippet exactly.
 */
export function linkSafeHighlights(
  markdown: string,
  query: string,
  highlights: SearchHighlight[],
): SearchHighlight[] {
  if (!markdown || !mayContainNoteLinkSyntax(markdown)) return highlights;
  const fromMarkdown = highlights.filter((h) => h.path === "markdown");
  if (!fromMarkdown.length) return highlights;
  if (markdown.length <= WINDOW * 2) {
    const projected = projectNoteLinks(markdown);
    if (fromMarkdown.every((h) => projected.includes(highlightText(h))))
      return highlights;
  }
  const rebuilt = projectedHighlight(markdown, query);
  return [...highlights.filter((h) => h.path !== "markdown"), ...rebuilt];
}

// The end of a note link: everything after its label.
const NOTE_LINK_END = /\]\(\s{0,9}<?inkleaf:[^)\n]{0,400}\)/gi;

// `from`, or the end of the link it falls inside, if that is before `hit`.
function startOutsideLink(markdown: string, from: number, hit: number): number {
  NOTE_LINK_END.lastIndex = Math.max(0, from - 420);
  for (let m; (m = NOTE_LINK_END.exec(markdown)) && m.index < hit; ) {
    const end = NOTE_LINK_END.lastIndex;
    if (end <= from) continue;
    if (end > hit) return from;
    if (m.index <= from) return end;
    // Inside the label, unless the bracket that opens it comes after `from`.
    let open = 1;
    for (let i = m.index - 1; i >= from && open > 0; i--) {
      const c = markdown[i];
      if ((c !== "[" && c !== "]") || markdown[i - 1] === "\\") continue;
      open += c === "]" ? 1 : -1;
    }
    return open > 0 && !markdown.slice(from, m.index).includes("\n\n") ? end : from;
  }
  return from;
}

function projectedHighlight(markdown: string, query: string): SearchHighlight[] {
  let source = markdown;
  if (source.length > WINDOW * 2) {
    // Project a window around the first raw hit, snapped to lines, so a
    // giant note never reaches the parser whole.
    const terms = query
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 2)
      .map(escapeRegExp);
    const hit = terms.length
      ? new RegExp(terms.join("|"), "i").exec(markdown)?.index ?? 0
      : 0;
    let from = Math.max(0, hit - WINDOW);
    let to = Math.min(markdown.length, hit + WINDOW);
    // Only up to the hit: in a long paragraph the next line starts after it.
    const lineStart = from > 0 ? markdown.indexOf("\n", from) + 1 : 0;
    if (lineStart > 0 && lineStart <= hit) from = lineStart;
    const lineEnd = markdown.lastIndexOf("\n", to);
    if (to < markdown.length && lineEnd > hit) to = lineEnd;
    // Never start or end inside a link: the rest of it wouldn't be projected.
    if (from > 0) from = startOutsideLink(markdown, from, hit);
    NOTE_LINK_END.lastIndex = hit;
    for (let m; (m = NOTE_LINK_END.exec(markdown)) && m.index < to; )
      if (m.index > hit && NOTE_LINK_END.lastIndex > to) to = m.index;
    source = markdown.slice(from, to);
  }
  const projected = projectNoteLinks(source);
  const built = buildHighlight(projected, query);
  return built.length > 0 ? built : buildExcerpt(projected);
}
