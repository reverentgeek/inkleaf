import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmAutolinkLiteralFromMarkdown } from "mdast-util-gfm-autolink-literal";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfm } from "micromark-extension-gfm";
import { parseNoteLinks } from "@inkleaf/note-links";

interface Node {
  type: string;
  value?: string;
  children?: Node[];
}

const LITERAL = new Set([
  "code",
  "inlineCode",
  "html",
  "image",
  "imageReference",
  "link",
  "linkReference",
  "definition",
  "footnoteReference",
]);

/**
 * `[[…]]` as the preview sees it: the complete remark-gfm tree, autolink
 * transform included, reading the visible text between other nodes.
 */
function previewReferences(markdown: string): string[] {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [
      gfmAutolinkLiteralFromMarkdown(),
      gfmFootnoteFromMarkdown(),
      gfmStrikethroughFromMarkdown(),
      gfmTableFromMarkdown(),
      gfmTaskListItemFromMarkdown(),
    ],
  }) as Node;
  const out: string[] = [];
  const walk = (node: Node) => {
    if (LITERAL.has(node.type)) return;
    let run = "";
    const flush = () => {
      for (const m of run.matchAll(/(!?)\[\[([^[\]\n\r]*)\]\]/g))
        if (!m[1] && m[2].trim()) out.push(m[2].trim());
      run = "";
    };
    for (const child of node.children ?? []) {
      if (child.type === "text") run += child.value;
      else {
        flush();
        walk(child);
      }
    }
    flush();
  };
  walk(tree);
  return out;
}

test("unbound references agree with the preview's autolinks", () => {
  // Tokens chosen to stress the autolink transform: URL starts, domains,
  // punctuation, quotes, emphasis, accents and emoji. The parser rejects
  // references inside visible URLs exactly as the transform links them.
  const tokens = [
    "www.", "www.x.com", "http://", "https://a.b", "x_y", "a.b", "x", "_", "%",
    "<", ">", "@", "[[x]]", "[[y]]", " ", ",", ".", "(", ")", '"', "[", "]", "*",
    "~", "/", "?", ":", "'", "-", "!", "&", "#", "=", "é", "😀", "`", "&amp;",
    "&#119;", "a@b.co", "\n", "> ",
  ];
  let seed = 11;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const failures: string[] = [];
  let checked = 0;
  for (let n = 0; n < 60000 && failures.length < 5; n++) {
    let markdown = "";
    const length = 2 + Math.floor(random() * 8);
    for (let i = 0; i < length; i++) markdown += tokens[Math.floor(random() * tokens.length)];
    if (!markdown.includes("[[")) continue;
    checked++;
    const preview = previewReferences(markdown);
    const parsed = parseNoteLinks(markdown)
      .filter((o) => o.kind === "unbound")
      .map((o) => o.label);
    if (JSON.stringify(preview) !== JSON.stringify(parsed))
      failures.push(`${JSON.stringify(markdown)} preview ${JSON.stringify(preview)} parsed ${JSON.stringify(parsed)}`);
  }
  assert.ok(checked > 10000, `checked ${checked}`);
  assert.deepEqual(failures, []);
});

test("a URL that starts inside the brackets is part of a title", () => {
  // The preview links `www.example.com` inside these brackets. The parser
  // deliberately keeps the reference so titles containing URLs round-trip.
  const markdown = "[[www.example.com]] and [[bob@example.com]]";
  assert.deepEqual(previewReferences(markdown), []);
  assert.deepEqual(
    parseNoteLinks(markdown).map((o) => o.label),
    ["www.example.com", "bob@example.com"],
  );
});
