import {
  useCallback,
  useLayoutEffect,
  useRef,
  useImperativeHandle,
  forwardRef,
} from "react";
import {
  ExternalChange,
  Transaction,
  useCodeMirror,
} from "@uiw/react-codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import * as prettier from "prettier/standalone";
import * as markdownPlugin from "prettier/plugins/markdown";
import { sameLinkOccurrences } from "@inkleaf/note-links";
import { useAppStore } from "../../stores/appStore";

const urlPattern = /https?:\/\/[^\s)>\]]+/g;

const cmdClickOpen = EditorView.domEventHandlers({
  click(event, view) {
    if (!event.metaKey) return false;

    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return false;

    const line = view.state.doc.lineAt(pos);
    const lineText = line.text;
    const colOffset = pos - line.from;

    let match: RegExpExecArray | null;
    urlPattern.lastIndex = 0;
    while ((match = urlPattern.exec(lineText)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (colOffset >= start && colOffset <= end) {
        event.preventDefault();
        invoke("open_external", { url: match[0] }).catch(() => {
          window.open(match![0], "_blank", "noopener,noreferrer");
        });
        return true;
      }
    }

    return false;
  },
});

interface MarkdownEditorProps {
  noteId: string;
  onChange: (value: string) => void;
}

export interface MarkdownEditorHandle {
  format: () => void;
  focus: () => void;
}

const baseTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "15px",
  },
  ".cm-scroller": {
    fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
    padding: "16px",
  },
  ".cm-content": {
    caretColor: "var(--ink-accent-light)",
  },
  "&.cm-focused": {
    outline: "none",
  },
});

// Kept at a stable reference so @uiw/react-codemirror doesn't reconfigure the
// editor on every parent re-render (e.g. sync-status polling). Reconfiguration
// closes the open search panel, which made Cmd+F Find/Replace flash and vanish.
const editorExtensions = [
  markdown(),
  baseTheme,
  EditorView.lineWrapping,
  cmdClickOpen,
];

// Also stable-by-reference — an inline object here would make
// @uiw/react-codemirror reconfigure (and drop the search panel) each render.
const editorBasicSetup = {
  lineNumbers: false,
  foldGutter: false,
  highlightActiveLine: true,
};

// Preserve selections and undo history outside the changed range.
function changedRange(oldText: string, next: string) {
  let prefixLen = 0;
  const minLen = Math.min(oldText.length, next.length);
  while (prefixLen < minLen && oldText[prefixLen] === next[prefixLen]) {
    prefixLen++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefixLen &&
    oldText[oldText.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix++;
  }

  const from = prefixLen;
  const to = oldText.length - suffix;
  const insert = next.slice(prefixLen, next.length - suffix);
  return { from, to, insert };
}

const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditor({ noteId, onChange }, ref) {
    const storeTheme = useAppStore((s) => s.theme);
    // The parent keys this component by note ID. Leave value unset so
    // the wrapper can never replay a delayed React render over typing.
    const { view, setContainer } = useCodeMirror({
      onChange,
      extensions: editorExtensions,
      theme: storeTheme === "dark" ? oneDark : "light",
      basicSetup: editorBasicSetup,
    });
    const initialized = useRef<EditorView | null>(null);
    const savedBody = useAppStore((s) =>
      s.drafts[noteId]
        ? undefined
        : s.notes.find((n) => n._id === noteId)?.markdown,
    );
    useLayoutEffect(() => {
      if (!view) return;
      // Seed a new editor from a recovered or pending draft. Once mounted,
      // only a clean snapshot (including a discard) may change its text.
      const draft = useAppStore.getState().drafts[noteId];
      if (draft && initialized.current === view) return;
      initialized.current = view;
      const body = draft?.note.markdown ?? savedBody;
      if (body === undefined) return;
      const current = view.state.doc.toString();
      if (current === body) return;
      view.dispatch({
        changes: changedRange(current, body),
        annotations: [
          ExternalChange.of(true),
          Transaction.addToHistory.of(false),
        ],
      });
    }, [view, noteId, savedBody]);

    const formatContent = useCallback(async () => {
      if (!view) return;

      const oldText = view.state.doc.toString();
      if (!oldText.trim()) return;

      let formatted: string;
      try {
        formatted = await prettier.format(oldText, {
          parser: "markdown",
          plugins: [markdownPlugin],
          proseWrap: "preserve",
          tabWidth: 2,
        });
      } catch {
        return;
      }

      // Remove trailing newline prettier adds
      formatted = formatted.replace(/\n$/, "");

      if (formatted === oldText) return;

      // If the user typed while prettier was running, discard the result
      if (!view.dom.isConnected || view.state.doc.toString() !== oldText) return;

      // Formatting must never add, drop or retarget a note link.
      if (!sameLinkOccurrences(oldText, formatted)) {
        useAppStore.getState().showToast({
          message: "Formatting skipped because it would change a note link.",
        });
        return;
      }

      // Save cursor line/column so we can restore after formatting.
      // Line/column survives table reformatting (prettier pads cells but
      // doesn't add/remove rows), unlike a raw character offset.
      const cursor = view.state.selection.main.head;
      const cursorLine = view.state.doc.lineAt(cursor);
      const lineNum = cursorLine.number; // 1-based
      const col = cursor - cursorLine.from;

      // Map cursor to the same line/column in the formatted text
      const formattedLines = formatted.split("\n");
      const targetLineIdx = Math.min(lineNum - 1, formattedLines.length - 1);
      let newCursor = 0;
      for (let i = 0; i < targetLineIdx; i++) {
        newCursor += formattedLines[i].length + 1;
      }
      newCursor += Math.min(col, formattedLines[targetLineIdx].length);

      // A format is an ordinary local edit and flows through onChange once.
      view.dispatch({
        changes: changedRange(oldText, formatted),
        selection: { anchor: newCursor },
      });
    }, [view]);

    useImperativeHandle(
      ref,
      () => ({ format: formatContent, focus: () => view?.focus() }),
      [formatContent, view],
    );
    return <div ref={setContainer} className="h-full" />;
  },
);

export default MarkdownEditor;
