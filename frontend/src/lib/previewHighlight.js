// @ts-check
// Syntax highlighting for the preview, shared by every processor.
//
// rehype-highlight registers every common grammar each time a processor is
// built, and react-markdown builds one per render: on a note with thousands
// of rendered groups that registration dominated opening it in Preview. The
// transformer only reads the registry, so build it once and hand the same
// transformer to every processor. The output is unchanged;
// tests/markdown-blocks.test.mjs compares it with rehype-highlight.
import rehypeHighlight from "rehype-highlight";

const highlight = rehypeHighlight();

export function rehypeSharedHighlight() {
  return highlight;
}
