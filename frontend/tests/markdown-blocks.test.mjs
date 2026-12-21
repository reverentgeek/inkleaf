import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { splitMarkdownBlocks } from "../src/lib/markdownBlocks.js";

// Same plugins as MarkdownPreview. React separates top-level blocks with a
// newline, so joining chunk renders with one must reproduce the whole.
const render = (markdown) =>
  renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeHighlight] },
      markdown,
    ),
  );

function assertSame(markdown, label) {
  const blocks = splitMarkdownBlocks(markdown);
  assert.equal(blocks.join("\n"), markdown, `${label}: chunks lose bytes`);
  assert.equal(
    blocks.map(render).join("\n"),
    render(markdown),
    `${label}: ${JSON.stringify(markdown)} split as ${JSON.stringify(blocks)}`,
  );
  return blocks;
}

const counterexamples = {
  typingListFence:
    "- step\n\n  ```\n\nNext paragraph.\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\nEnd.\n",
  htmlCommentInList: "- item\n  <!-- open\n\nafter\n\n```\nx\n\ny\n```\n",
  multilineLabel: "See [foo bar].\n\n[foo\nbar]: https://example.com\n",
  escapedLabel: "See [a\\]b].\n\n[a\\]b]: https://example.com\n",
  defInQuote: "[foo]\n\n> [foo]: https://example.com\n",
  defInList: "[foo]\n\nbar\n\n- [foo]: https://example.com\n",
  fnInQuote: "Note[^n].\n\n> [^n]: inside quote\n",
  indentedFakeClose: "```\ncode\n    ```\n\nafter\n```\n",
  indentedFakeOpen: "    ```\n    x\n\ntext\n\n```\na\n\nb\n```\n",
  backtickInfo: "``` not a fence ` here\n\ntext\n\n```\ncode\n\nmore\n```\n",
  listFence: "- item\n\n  ```\n  code\n\nafter list\n\n```\nreal code\n\nmore\n```\n",
  htmlDivFence: "<div>\n```\n</div>\n\ntext\n\n```\ncode\n\nmore\n```\n",
  nbsp: "foo\n\u00a0\nbar\n",
  crlf: "a\r\n\r\nb\r\n\r\n```\r\nx\r\n\r\ny\r\n```\r\n",
  loneCr: "a\r\rb\n\nc\n",
  tildeInFence: "~~~\na\n```\n\nb\n~~~\n",
  unclosedFence: "intro\n\n```\ncode\n\nstill code\n",
  looseLists:
    "- a\n\n  continued\n\n- b\n  - nested\n\n1. one\n\n2. two\n\nafter\n",
  indentedCode: "para\n\n    code\n\n    more code\n\ntext\n",
  tabs: "a\n\n\tcode\n\nb\n",
  tasksAndTables:
    "- [x] done\n- [ ] todo\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n> quote\n>\n> more\n\nSetext\n------\n\n***\n",
};

test("chunked renders match whole renders for known counterexamples", () => {
  for (const [name, markdown] of Object.entries(counterexamples))
    assertSame(markdown, name);
});

test("an ordinary multi-block note is actually split", () => {
  const note =
    "# Title\n\nIntro with **bold**.\n\n- one\n- two\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nEnd.\n";
  const blocks = assertSame(note, "ordinary");
  // A list cannot be split from the paragraph that precedes it.
  assert.equal(blocks.length, 5);
  assert.ok(blocks[2].startsWith("```js") && blocks[2].includes("const b"));
});

test("random combinations of fragments render identically", () => {
  const fragments = [
    "# Heading", "Paragraph *text*", "- item", "  indented", "    code",
    "1. first", "2) second", "> quote", ">", "```", "```js", "~~~", "````",
    "``` bad ` info", "| a | b |", "| - | - |", "| 1 | 2 |", "<div>", "</div>",
    "<!-- c", "-->", "[x]: https://x", "[^1]: note", "text[^1]", "---", "***",
    "\t", " ", "\u00a0", "- [ ] task", "Setext", "===", "  - nested",
    ...Array(12).fill(""),
  ];
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  let split = 0;
  for (let i = 0; i < 2000; i++) {
    const lines = [];
    for (let n = 3 + (next() % 12); n > 0; n--)
      lines.push(fragments[next() % fragments.length]);
    if (assertSame(lines.join("\n"), "random " + i).length > 1) split++;
  }
  // Guard against rules so strict that the comparison becomes vacuous.
  assert.ok(split > 200, `only ${split} of 2000 notes were split`);
});

// The preview's own Markdown plugin with note links: chunks must still
// reproduce the whole render, and brackets must win in both.
// Bundled with Vite, so this runs on any supported Node.
async function loadPreviewLinks() {
  const { build } = await import("vite");
  const { fileURLToPath } = await import("node:url");
  const result = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "warn",
    publicDir: false,
    // Node conditions, with every dependency bundled into one module.
    ssr: { noExternal: true },
    build: {
      write: false,
      minify: false,
      emptyOutDir: false,
      copyPublicDir: false,
      ssr: fileURLToPath(new URL("../src/lib/previewLinks.ts", import.meta.url)),
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output);
  const [chunk] = outputs.filter((o) => o.type === "chunk");
  return import("data:text/javascript;base64," + Buffer.from(chunk.code).toString("base64"));
}
const { remarkInkleaf, NOTE_LINK_ELEMENT } = await loadPreviewLinks();
const ID = "507f1f77bcf86cd799439011";
const linkComponents = {
  [NOTE_LINK_ELEMENT]: ({ children, ...props }) =>
    createElement(
      "note-link",
      { kind: props["data-kind"], target: props["data-target"] },
      children,
    ),
};
const renderLinks = (markdown) =>
  renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkInkleaf],
        rehypePlugins: [rehypeHighlight],
        components: linkComponents,
      },
      markdown,
    ),
  );

const { scanNoteLinks, scanNoteLinkTree } = await import("@inkleaf/note-links");

// Runs before remarkInkleaf's transform and sees the tree remark built.
function remarkCompareScan() {
  return (tree, file) => {
    const source = String(file.value);
    const before = JSON.stringify(tree);
    assert.deepEqual(scanNoteLinkTree(source, tree), scanNoteLinks(source), JSON.stringify(source));
    assert.equal(JSON.stringify(tree), before);
  };
}

test("note links render identically chunked and whole", () => {
  const fragments = [
    "[[Orchard]]", "See [[Orchard plan]] and [[www.example.com]].",
    "[[bob@example.com]] and bob@example.com", `[Label](inkleaf:note/${ID})`,
    "[bad](inkleaf:note/123)", `[ref]: inkleaf:note/${ID}`, "[ref] here",
    "`[[code]]`", "\\[[escaped]]", "![[embed]]", "https://example.com/x",
    "[[https://example.com/inside]]", "[[split", "label]]", "- [[item]]",
    "> [[quoted]]", "```", "# [[Heading]]", "| [[a]] | b |", "| - | - |",
    "<div>", "</div>", "[^1]: [[foot]]", "text[^1]",
    ...Array(10).fill(""),
  ];
  let seed = 11;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  let split = 0;
  let links = 0;
  for (let i = 0; i < 1500; i++) {
    const lines = [];
    for (let n = 3 + (next() % 12); n > 0; n--)
      lines.push(fragments[next() % fragments.length]);
    const markdown = lines.join("\n");
    const blocks = splitMarkdownBlocks(markdown);
    const whole = renderLinks(markdown);
    assert.equal(
      blocks.map(renderLinks).join("\n"),
      whole,
      `random ${i}: ${JSON.stringify(markdown)} split as ${JSON.stringify(blocks)}`,
    );
    if (blocks.length > 1) split++;
    if (whole.includes("<note-link")) links++;
    // Nothing inside double brackets becomes an external link.
    assert.doesNotMatch(whole, /href="(https?:\/\/example\.com\/inside|http:\/\/www\.example\.com)"/);
  }
  assert.ok(split > 200 && links > 500, `${split} split, ${links} with links`);
});

test("the preview's remark tree scans exactly like scanNoteLinks", () => {
  const fragments = [
    "[[Orchard]]", `[L](inkleaf:note/${ID})`, "[bad](inkleaf:note/1)", "<inkleaf:note/2>",
    `[r]: inkleaf:note/${ID}`, "[r]", "`[[c]]`", "\\[[e]]", "[[www.example.com]]",
    "- [[i]]", "> [[q]]", "```", "| [[a]] |", "| - |", "&#91;[x]]", "\uFEFF[[bom]]", "",
  ];
  let seed = 5;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (let i = 0; i < 600; i++) {
    const lines = [];
    for (let n = 2 + (next() % 8); n > 0; n--) lines.push(fragments[next() % fragments.length]);
    renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        { remarkPlugins: [remarkCompareScan, remarkInkleaf], components: linkComponents },
        lines.join("\n"),
      ),
    );
  }
});
