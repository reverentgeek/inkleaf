// Remark plugin for the preview: GFM exactly as the note-link parser reads
// it, with note links recognized in the Markdown tree before URL
// sanitization.
//
// The parser's syntax keeps the autolink-literal transform aside, so every
// text node still has a source position here. Each `[[…]]` occurrence
// becomes one note-link element, each bound link and each malformed
// internal destination is marked by its source range, and only then are
// URLs in the remaining text linked. Brackets win: a URL or email inside
// `[[…]]` is part of the title and can never become an external link.
import {
  isInternalNoteUrl,
  mayContainNoteLinkSyntax,
  noteLinkSyntax,
  scanNoteLinkTree,
  textValueOffsets,
  type MalformedNoteLink,
  type NoteLinkOccurrence,
} from "@inkleaf/note-links";

interface Point {
  line?: number;
  column?: number;
  offset?: number;
}
interface MdNode {
  type: string;
  url?: string;
  value?: string;
  children?: MdNode[];
  position?: { start: Point; end: Point };
  data?: Record<string, unknown>;
}

/** Element name of rendered note links. */
export const NOTE_LINK_ELEMENT = "inkleaf-note-link";

// Content the preview treats as literal or as another destination.
const LITERAL = new Set([
  "code",
  "inlineCode",
  "html",
  "image",
  "imageReference",
  "definition",
  "footnoteReference",
  "yaml",
  "toml",
]);

function noteLink(
  kind: "bound" | "unbound" | "malformed",
  label: string,
  targetId: string | null,
) {
  return {
    hName: NOTE_LINK_ELEMENT,
    hProperties: {
      dataKind: kind,
      dataLabel: label,
      ...(targetId ? { dataTarget: targetId } : {}),
    },
  };
}

function markNoteLinks(tree: MdNode, source: string) {
  // micromark positions skip one leading byte order mark.
  const bom = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const src = bom ? source.slice(1) : source;
  // Scan the tree remark already built, before anything changes it, so a
  // linked chunk is parsed once.
  const scan = scanNoteLinkTree(source, tree);
  const unbound: NoteLinkOccurrence[] = [];
  const bound = new Map<number, NoteLinkOccurrence>();
  for (const o of scan.occurrences) {
    const shifted = { ...o, start: o.start - bom, end: o.end - bom };
    if (o.kind === "bound") bound.set(shifted.start, shifted);
    else unbound.push(shifted);
  }
  const malformed = new Map<number, MalformedNoteLink>(
    scan.malformed.map((m) => [m.start - bom, { ...m, start: m.start - bom, end: m.end - bom }]),
  );

  const splitText = (node: MdNode): MdNode[] => {
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from === undefined || to === undefined) return [node];
    const inside = unbound.filter((o) => o.start >= from && o.end <= to);
    if (!inside.length) return [node];
    const value = node.value ?? "";
    const map = textValueOffsets(src, from, to, value);
    if (!map)
      // Unaligned: keep the text, but never let a URL in it become a link.
      return [{ type: "inkleafText", value, position: node.position }];
    const out: MdNode[] = [];
    let cursor = 0;
    for (const o of inside) {
      const start = map[o.start - from];
      const end = map[o.end - from];
      if (start > cursor)
        out.push({ type: "text", value: value.slice(cursor, start) });
      out.push({
        type: "inkleafNoteLink",
        // Only offsets matter here. Positions need a line and column to
        // reach the rendered element.
        position: {
          start: { line: 1, column: 1, offset: o.start },
          end: { line: 1, column: 1, offset: o.end },
        },
        data: {
          ...noteLink("unbound", o.label, null),
          hChildren: [{ type: "text", value: o.label }],
        },
      });
      cursor = end;
    }
    if (cursor < value.length)
      out.push({ type: "text", value: value.slice(cursor) });
    return out;
  };

  const visit = (node: MdNode) => {
    if (LITERAL.has(node.type)) return;
    const start = node.position?.start.offset;
    if (node.type === "link" || node.type === "linkReference") {
      const occurrence = start !== undefined ? bound.get(start) : undefined;
      const bad = start !== undefined ? malformed.get(start) : undefined;
      if (node.type === "link" && occurrence) {
        node.data = {
          ...node.data,
          ...noteLink("bound", occurrence.label, occurrence.targetId),
        };
      } else if (bad || (node.type === "link" && isInternalNoteUrl(node.url ?? ""))) {
        node.data = { ...node.data, ...noteLink("malformed", bad?.label ?? "", null) };
      }
      // Links never contain note links.
      return;
    }
    if (!node.children) return;
    const children: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === "text") children.push(...splitText(child));
      else {
        visit(child);
        children.push(child);
      }
    }
    node.children = children;
  };
  visit(tree);
}

/**
 * Use in place of remark-gfm. Parses GFM with the note-link parser's own
 * extensions, so the preview and the link index read the same tree.
 */
export function remarkInkleaf(this: { data: () => Record<string, unknown[]> }) {
  const data = this.data();
  const syntax = noteLinkSyntax();
  (data.micromarkExtensions ??= []).push(...syntax.micromarkExtensions);
  (data.fromMarkdownExtensions ??= []).push(...syntax.fromMarkdownExtensions);
  return (tree: MdNode, file: { value: unknown }) => {
    const source = String(file.value ?? "");
    if (mayContainNoteLinkSyntax(source)) markNoteLinks(tree, source);
    syntax.autolinkTransform(tree);
  };
}
