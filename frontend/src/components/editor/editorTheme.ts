import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

// The editor in the app's own colors. They are CSS variables, so switching the
// theme needs no new extension, which would close the search panel.
const highlight = HighlightStyle.define([
  { tag: tags.heading, color: "var(--ink-text)", fontWeight: "700" },
  { tag: tags.strong, color: "var(--ink-text)", fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: "var(--ink-accent-text)" },
  // Markdown's own marks, and a link's long address.
  {
    tag: [tags.processingInstruction, tags.url, tags.labelName, tags.contentSeparator, tags.comment],
    color: "var(--ink-quiet)",
  },
]);

const theme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "15px",
    color: "var(--ink-body)",
    backgroundColor: "var(--ink-bg)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    padding: "16px",
  },
  ".cm-content": { caretColor: "var(--ink-accent-text)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--ink-accent-text)" },
  "&.cm-focused": { outline: "none" },
  ".cm-activeLine": { backgroundColor: "var(--ink-raised)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: "var(--ink-mark)" },
  ".cm-selectionMatch": { backgroundColor: "var(--ink-selected)" },
  "&.cm-focused .cm-matchingBracket, .cm-matchingBracket": {
    backgroundColor: "var(--ink-selected)",
    outline: "1px solid var(--ink-edge)",
  },
  "&.cm-focused .cm-nonmatchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "transparent",
    color: "var(--ink-danger-text)",
  },

  // Find and replace
  ".cm-panels": {
    backgroundColor: "var(--ink-bg)",
    color: "var(--ink-body)",
    fontFamily: "var(--font-sans)",
  },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--ink-line)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--ink-line)" },
  ".cm-panel.cm-search": { padding: "8px 32px 8px 16px", fontSize: "12px" },
  ".cm-panel.cm-search label": { fontSize: "12px" },
  ".cm-textfield": {
    height: "28px",
    padding: "0 8px",
    fontSize: "12px",
    color: "var(--ink-text)",
    backgroundColor: "var(--ink-bg)",
    border: "1px solid var(--ink-edge)",
    borderRadius: "8px",
  },
  ".cm-button": {
    height: "28px",
    padding: "0 8px",
    fontSize: "12px",
    color: "var(--ink-body)",
    backgroundImage: "none",
    backgroundColor: "var(--ink-raised)",
    border: "0",
    borderRadius: "8px",
  },
  ".cm-button:hover, .cm-button:active": {
    backgroundImage: "none",
    backgroundColor: "var(--ink-selected)",
    color: "var(--ink-text)",
  },
  ".cm-panel.cm-search [name=close]": {
    width: "24px",
    height: "24px",
    top: "8px",
    right: "8px",
    color: "var(--ink-quiet)",
  },
  ".cm-searchMatch": { backgroundColor: "var(--ink-mark)" },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--ink-mark)",
    outline: "2px solid var(--ink-focus)",
  },

  // The `[[` list
  ".cm-tooltip": {
    color: "var(--ink-body)",
    backgroundColor: "var(--ink-bg)",
    border: "1px solid var(--ink-line)",
    borderRadius: "8px",
    boxShadow: "var(--ink-shadow)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    padding: "4px",
    fontFamily: "var(--font-sans)",
    fontSize: "13px",
    lineHeight: "18px",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    padding: "4px 8px",
    borderRadius: "4px",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    color: "var(--ink-text)",
    backgroundColor: "var(--ink-selected)",
  },
  ".cm-completionDetail": {
    marginLeft: "8px",
    fontSize: "12px",
    fontStyle: "normal",
    color: "var(--ink-quiet)",
  },
  ".cm-tooltip-autocomplete .cm-note-candidate": { whiteSpace: "normal" },
  ".cm-note-candidate-extra": {
    maxWidth: "28em",
    overflow: "hidden",
    fontSize: "12px",
    color: "var(--ink-quiet)",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
});

export const editorTheme = [theme, syntaxHighlighting(highlight)];
