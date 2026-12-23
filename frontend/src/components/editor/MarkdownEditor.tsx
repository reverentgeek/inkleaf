import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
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
import { EditorSelection, EditorState, type Text } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  autocompletion,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { invoke } from "@tauri-apps/api/core";
import {
  mayContainNoteLinkSyntax,
  scanNoteLinks,
  serializeNoteLink,
  serializeTitleReference,
  type NoteLinkScan,
} from "@inkleaf/note-links";
import { useAppStore, type Toast } from "../../stores/appStore";
import {
  formatInWorker,
  INLINE_SCAN_MAX_UNITS,
  scanForAction,
  WorkerTimeout,
  WorkerUnavailable,
} from "../../lib/workerClient";
import {
  activeNotes,
  createAndLink,
  exactMatches,
  linkCandidates,
  registerEditor,
  type LinkCandidate,
} from "../../lib/noteLinks";
import type { LinkToken } from "../../lib/linkTypes";
import { editorForm, followChange, type Edit, type Range } from "../../lib/trackedLink";

const urlPattern = /https?:\/\/[^\s)>\]]+/g;
const isMac =
  typeof navigator !== "undefined" && navigator.platform.includes("Mac");

type FoundToken = Omit<LinkToken, "noteId" | "source" | "literal">;

// Edits remembered per editor, to follow a link found in a slightly older text.
const MAX_EDITS = 200;

const listTokens = (scan: NoteLinkScan, offset = 0): FoundToken[] => [
  ...scan.occurrences.map((o) => ({
    start: o.start + offset,
    end: o.end + offset,
    kind: o.kind,
    label: o.label,
    targetId: o.targetId,
  })),
  ...scan.malformed.map((m) => ({
    start: m.start + offset,
    end: m.end + offset,
    kind: "malformed" as const,
    label: m.label,
    targetId: null,
  })),
];

// Text on each side of the pointer parsed at once in a long note.
const NEARBY_UNITS = 2_000;
// A click acts on the nearby text if a full scan takes longer than this.
const CLICK_SCAN_MS = 1_500;

// Links per document, so repeated clicks don't parse again. Only short notes
// are parsed whole here: some text takes the parser seconds, which would
// freeze the page. `exact` is false for links read from the text around
// `pos` alone, which can't tell, for example, that a code block began earlier.
const scans = new WeakMap<Text, FoundToken[]>();
function tokensNear(doc: Text, pos: number): { tokens: FoundToken[]; exact: boolean } {
  const known = scans.get(doc);
  if (known) return { tokens: known, exact: true };
  if (doc.length <= INLINE_SCAN_MAX_UNITS) {
    const text = doc.toString();
    const tokens = mayContainNoteLinkSyntax(text) ? listTokens(scanNoteLinks(text)) : [];
    scans.set(doc, tokens);
    return { tokens, exact: true };
  }
  const from = Math.max(0, pos - NEARBY_UNITS);
  const text = doc.sliceString(from, pos + NEARBY_UNITS);
  return {
    tokens: mayContainNoteLinkSyntax(text) ? listTokens(scanNoteLinks(text), from) : [],
    exact: false,
  };
}

/** Every link in the document. A long one is parsed off the main thread. */
async function scanDoc(doc: Text): Promise<FoundToken[]> {
  const near = tokensNear(doc, 0);
  if (near.exact) return near.tokens;
  const { tokens } = await scanForAction(doc.toString());
  scans.set(doc, tokens);
  return tokens;
}

// A link on the pointer's own line, whatever the text before it is. Only a
// full scan can tell whether that line is inside a code block.
function tokensOnLine(doc: Text, pos: number): FoundToken[] {
  const line = doc.lineAt(pos);
  const from = Math.max(line.from, pos - NEARBY_UNITS);
  const text = doc.sliceString(from, Math.min(line.to, pos + NEARBY_UNITS));
  const start = text.length - text.trimStart().length;
  return mayContainNoteLinkSyntax(text)
    ? listTokens(scanNoteLinks(text.slice(start)), from + start)
    : [];
}

const covering = (tokens: FoundToken[], pos: number) =>
  tokens.find((t) => pos >= t.start && pos < t.end);

const asLinkToken = (doc: Text, noteId: string, t: FoundToken): LinkToken => ({
  noteId,
  source: doc.toString(),
  start: t.start,
  end: t.end,
  literal: doc.sliceString(t.start, t.end),
  kind: t.kind,
  label: t.label,
  targetId: t.targetId,
  unverified: t.unverified,
});

export type EditorLinkAction = (token: LinkToken) => void;

// Modifier-click follows a note link in the app, offers the picker for an
// unbound or malformed one, and opens other URLs externally. Brackets win:
// a URL inside `[[…]]` or any internal link range never opens externally.
type ClickTarget =
  | { kind: "token"; token: FoundToken }
  // A long note: only a full scan can tell. `guess` is what the text around
  // the pointer suggests.
  | { kind: "scan"; find: (tokens: FoundToken[]) => FoundToken | null; guess: FoundToken | null; url: string | null; pos: number }
  | { kind: "url"; url: string }
  | null;

// What a modifier-click at the pointer would act on: the character under
// the pointer, not the nearest caret position, so a click just past a
// link's last character is not on the link.
function clickTarget(view: EditorView, event: MouseEvent): ClickTarget {
  const hit = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY });
  if (hit === null) return null;
  const pos = hit.assoc < 0 ? hit.pos - 1 : hit.pos;
  if (pos < 0 || pos >= view.state.doc.length) return null;
  const line = view.state.doc.lineAt(pos);
  if (hit.assoc < 0 && hit.pos === line.to) {
    // Beyond the end of the line.
    const end = view.coordsAtPos(hit.pos, -1);
    if (end && event.clientX > end.right + 1) return null;
  }
  const { tokens, exact } = tokensNear(view.state.doc, pos);
  const colOffset = pos - line.from;
  let url: { text: string; from: number; to: number } | null = null;
  for (const match of line.text.matchAll(urlPattern)) {
    const end = match.index + match[0].length;
    if (colOffset >= match.index && colOffset < end)
      url = { text: match[0], from: line.from + match.index, to: line.from + end };
  }
  const under = (list: FoundToken[]) =>
    covering(list, pos) ??
    // A URL that reaches into a link token belongs to that token.
    (url && list.find((t) => t.start < url.to && t.end > url.from)) ??
    null;
  const token = under(tokens);
  if (!exact) {
    const { doc } = view.state;
    const before = doc.sliceString(Math.max(0, pos - NEARBY_UNITS), pos + 1);
    const after = doc.sliceString(pos, pos + NEARBY_UNITS);
    // Any brackets around the pointer may be a link. A plain URL opens at
    // once unless link syntax is near.
    const possible = url
      ? mayContainNoteLinkSyntax(before + after)
      : /[[<]/.test(before) && /[\])>]/.test(after);
    if (possible)
      return {
        kind: "scan",
        find: under,
        guess: token ?? under(tokensOnLine(doc, pos)),
        url: url?.text ?? null,
        pos: hit.pos,
      };
  }
  if (token) return { kind: "token", token };
  return url && { kind: "url", url: url.text };
}

function openUrl(url: string) {
  invoke("open_external", { url }).catch(() => {
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

function linkClickHandler(
  noteId: string,
  onLink: { current: EditorLinkAction | undefined },
) {
  const modifier = (event: MouseEvent) =>
    isMac ? event.metaKey : event.ctrlKey || event.metaKey;
  return EditorView.domEventHandlers({
    // On a link, the modifier never adds or removes a cursor, so the
    // document under the pointer stays put and the click arrives.
    mousedown(event, view) {
      if (event.button !== 0 || !modifier(event)) return false;
      if (!clickTarget(view, event)) return false;
      event.preventDefault();
      return true;
    },
    click(event, view) {
      if (!modifier(event)) return false;
      const target = clickTarget(view, event);
      if (!target) return false;
      event.preventDefault();
      if (target.kind === "url") {
        openUrl(target.url);
        return true;
      }
      const { doc } = view.state;
      const act = (token: FoundToken) => onLink.current?.(asLinkToken(doc, noteId, token));
      if (target.kind === "token") {
        act(target.token);
        return true;
      }
      void Promise.race([
        scanDoc(doc).then(target.find),
        new Promise<never>((_, reject) => setTimeout(reject, CLICK_SCAN_MS)),
      ])
        // Too slow to be sure. Following a link changes nothing, and an edit
        // waits until the scan confirms it.
        .catch(() => target.guess && { ...target.guess, unverified: true })
        .then((token) => {
          // Typing, or leaving the note, withdraws the click.
          if (view.state.doc !== doc || !view.dom.isConnected) return;
          if (token) act(token);
          else if (target.url) openUrl(target.url);
          // Not a link: add a cursor, as this click does elsewhere.
          else
            view.dispatch({
              selection: view.state.selection.addRange(EditorSelection.cursor(target.pos)),
            });
        });
      return true;
    },
  });
}

// Nodes of the Markdown syntax tree where `[[` is literal text.
const LITERAL_NODES = new Set([
  "InlineCode",
  "CodeText",
  "FencedCode",
  "CodeBlock",
  "HTMLBlock",
  "HTMLTag",
  "CommentBlock",
  "Comment",
  "URL",
  "Autolink",
]);

function inLiteral(state: EditorState, pos: number) {
  type Node = { name: string; parent: Node | null };
  for (
    let node = syntaxTree(state).resolveInner(pos, -1) as Node | null;
    node;
    node = node.parent
  )
    if (LITERAL_NODES.has(node.name)) return true;
  return false;
}

function escapedAt(text: string, index: number) {
  let count = 0;
  for (let k = index - 1; k >= 0 && text[k] === "\\"; k--) count++;
  return count % 2 === 1;
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
});

type LinkCompletion = Completion & { candidate?: LinkCandidate };

// The `[[` picker: active local titles from the note store, regardless of
// sidebar filters or Atlas. Choosing a note replaces the typed `[[…` (and
// a closing `]]`) with a bound link in one transaction, so one undo
// restores the typed text. Nothing binds until the author chooses.
function linkCompletionSource(noteId: string) {
  return (context: CompletionContext): CompletionResult | null => {
    const before = context.matchBefore(/\[\[[^[\]\n\r]*$/);
    if (!before) return null;
    const line = context.state.doc.lineAt(before.from);
    const lineText = line.text;
    const at = before.from - line.from;
    // `\[[` is literal, and `![[` is an embed elsewhere.
    if (escapedAt(lineText, at)) return null;
    if (at > 0 && lineText[at - 1] === "!" && !escapedAt(lineText, at - 1))
      return null;
    if (inLiteral(context.state, before.from + 1)) return null;
    const query = before.text.slice(2);
    if (/^\s/.test(query)) return null;
    const notes = activeNotes();
    const candidates = linkCandidates(query, notes, 40);
    const options: LinkCompletion[] = candidates.map((candidate, i) => ({
      label: candidate.title,
      detail: dateFormat.format(new Date(candidate.note.updatedAt)),
      type: "text",
      boost: 99 - i,
      candidate,
      apply: (view, completion, from, to) => {
        const end =
          view.state.sliceDoc(to, to + 2) === "]]" ? to + 2 : to;
        // Recheck before applying: still this note, still `[[` at `from`.
        if (
          useAppStore.getState().activeNoteId !== noteId ||
          view.state.sliceDoc(from, from + 2) !== "[["
        )
          return;
        const insert = serializeNoteLink(candidate.title, candidate.note._id);
        view.dispatch({
          changes: { from, to: end, insert },
          selection: { anchor: from + insert.length },
          annotations: [pickedCompletion.of(completion)],
          userEvent: "input.complete",
          scrollIntoView: true,
        });
      },
    }));
    const title = query.trim();
    if (title)
      options.push({
        label: `Create “${title}”`,
        detail: "New note",
        type: "keyword",
        boost: -99,
        apply: (view, completion, from, to) => {
          const end =
            view.state.sliceDoc(to, to + 2) === "]]" ? to + 2 : to;
          const insert = serializeTitleReference(title);
          view.dispatch({
            changes: { from, to: end, insert },
            selection: { anchor: from + insert.length },
            annotations: [pickedCompletion.of(completion)],
            userEvent: "input.complete",
          });
          // Then create the note and bind this reference on the server,
          // after saving what was typed.
          const token: LinkToken = {
            noteId,
            source: view.state.doc.toString(),
            start: from,
            end: from + insert.length,
            literal: insert,
            kind: "unbound",
            label: title,
            targetId: null,
          };
          // Same-title notes go through the picker's duplicate prompt, and
          // so does typing that is still saving.
          const ask = () =>
            useAppStore.getState().setLinkRequest({
              token,
              problem: "unbound",
              create: true,
            });
          if (exactMatches(title, activeNotes()).length) ask();
          else
            void createAndLink(token, title).then((outcome) => {
              if (outcome.status === "draft-saving" || outcome.status === "duplicates")
                ask();
            });
        },
      });
    return { from: before.from, options, filter: false };
  };
}

function renderCandidate(completion: LinkCompletion): Node | null {
  const candidate = completion.candidate;
  if (!candidate?.duplicate) return null;
  // Same-title notes: show what tells them apart.
  const extra = document.createElement("div");
  extra.className = "cm-note-candidate-extra";
  const parts = [
    candidate.excerpt || "Empty note",
    candidate.note.tags.length ? candidate.note.tags.join(", ") : "",
  ].filter(Boolean);
  extra.textContent = parts.join(" · ");
  return extra;
}

const linkAutocomplete = autocompletion({
  addToOptions: [{ render: renderCandidate, position: 90 }],
  optionClass: (completion) =>
    (completion as LinkCompletion).candidate ? "cm-note-candidate" : "",
});

interface MarkdownEditorProps {
  noteId: string;
  onChange: (value: string) => void;
  /** Modifier-click on a note link, unbound reference or malformed link. */
  onLinkAction?: EditorLinkAction;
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
  ".cm-tooltip-autocomplete .cm-note-candidate": {
    whiteSpace: "normal",
  },
  ".cm-note-candidate-extra": {
    fontSize: "11px",
    opacity: "0.75",
    paddingLeft: "4px",
    maxWidth: "28em",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
});

// Kept at a stable reference so @uiw/react-codemirror doesn't reconfigure the
// editor on every parent re-render (e.g. sync-status polling). Reconfiguration
// closes the open search panel, which made Cmd+F Find/Replace flash and vanish.
const editorExtensions = [markdown(), baseTheme, EditorView.lineWrapping];

// Also stable-by-reference — an inline object here would make
// @uiw/react-codemirror reconfigure (and drop the search panel) each render.
const editorBasicSetup = {
  lineNumbers: false,
  foldGutter: false,
  highlightActiveLine: true,
  // Added below with the note-link picker's rendering options.
  autocompletion: false,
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

// The last toast about a Format that failed. A later success removes it, but
// not a toast that something else has shown since.
let formatErrorToast: Toast | null = null;
function showFormatError(message: string) {
  useAppStore.getState().showToast({ message });
  formatErrorToast = useAppStore.getState().toast;
}
function clearFormatError() {
  const { toast, dismissToast } = useAppStore.getState();
  if (toast && toast === formatErrorToast) dismissToast();
  formatErrorToast = null;
}

const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditor({ noteId, onChange, onLinkAction }, ref) {
    const storeTheme = useAppStore((s) => s.theme);
    const linkAction = useRef<EditorLinkAction | undefined>(onLinkAction);
    linkAction.current = onLinkAction;
    const edits = useRef<Edit[]>([]);
    // Stable for this mounted note. The parent keys the editor by note ID.
    const extensions = useMemo(
      () => {
        const follow = EditorView.updateListener.of((update) => {
          for (const tr of update.transactions) {
            if (!tr.docChanged) continue;
            if (tr.annotation(ExternalChange)) {
              edits.current = [];
              followChange(noteId, tr.newDoc, null);
            } else {
              edits.current.push({ before: tr.startState.doc, changes: tr.changes.desc });
              if (edits.current.length > MAX_EDITS) edits.current.shift();
              followChange(noteId, tr.newDoc, tr.changes.desc);
            }
          }
        });
        // CodeMirror matches results to sources by identity, so the
        // language data must return the same function every time.
        const linkData = [{ autocomplete: linkCompletionSource(noteId) }];
        return [
          ...editorExtensions,
          linkAutocomplete,
          EditorState.languageData.of(() => linkData),
          linkClickHandler(noteId, linkAction),
          follow,
        ];
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [],
    );
    // The parent keys this component by note ID. Leave value unset so
    // the wrapper can never replay a delayed React render over typing.
    const { view, setContainer } = useCodeMirror({
      onChange,
      extensions,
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
      const stored = draft?.note.markdown ?? savedBody;
      if (stored === undefined) return;
      // The editor holds only \n line breaks. Comparing others would add lines.
      const body = editorForm(stored);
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

    // Link actions from the preview, the Links panel and the note picker
    // edit through this view, one checked transaction at a time.
    useEffect(() => {
      if (!view) return;
      return registerEditor(noteId, {
        getText: () => view.state.doc.toString(),
        current: () => ({ doc: view.state.doc, edits: edits.current }),
        replaceRange(from, to, expected, insert, options) {
          if (!view.dom.isConnected) return false;
          if (to > view.state.doc.length || view.state.sliceDoc(from, to) !== expected)
            return false;
          view.dispatch({
            changes: { from, to, insert },
            selection: { anchor: from + insert.length },
            userEvent: "input.link",
            annotations: [
              Transaction.addToHistory.of(true),
              ...(options?.external ? [ExternalChange.of(true)] : []),
            ],
          });
          return true;
        },
        reveal(from, to) {
          view.dispatch({
            selection: { anchor: from, head: to },
            effects: EditorView.scrollIntoView(from, { y: "center" }),
          });
        },
        focus: () => view.focus(),
      });
    }, [view, noteId]);

    // Select an occurrence another view asked for, such as a backlink in
    // the Links panel. Revalidate it against the current text first.
    const reveal = useAppStore((s) =>
      s.revealRequest?.noteId === noteId ? s.revealRequest : null,
    );
    useEffect(() => {
      if (!view || !reveal) return;
      useAppStore.getState().requestReveal(null);
      const show = ({ start, end }: Range) => {
        view.dispatch({
          selection: { anchor: start, head: end },
          effects: EditorView.scrollIntoView(start, { y: "center" }),
        });
        if (!view.dom.closest("[inert]")) view.focus();
      };
      const matches = (t: FoundToken) =>
        (reveal.targetId === null || t.targetId === reveal.targetId) &&
        (reveal.kind === null ? t.kind !== "malformed" : t.kind === reveal.kind);
      const { doc } = view.state;
      // Usually the link is still at the recorded range. Parse only that.
      const literal = doc.sliceString(reveal.start, reveal.end);
      const [only] =
        literal.length <= INLINE_SCAN_MAX_UNITS ? listTokens(scanNoteLinks(literal)) : [];
      if (only?.start === 0 && only.end === literal.length && only.label === reveal.label && matches(only)) {
        show(reveal);
        return;
      }
      // Otherwise the nearest one with the same label, then the nearest to
      // the same target.
      const { showToast } = useAppStore.getState();
      scanDoc(doc).then(
        (found) => {
          if (!view.dom.isConnected || view.state.doc !== doc) return;
          const tokens = found.filter(matches);
          const byDistance = (list: FoundToken[]) =>
            [...list].sort(
              (a, b) => Math.abs(a.start - reveal.start) - Math.abs(b.start - reveal.start),
            )[0];
          const target =
            byDistance(tokens.filter((t) => t.label === reveal.label)) ?? byDistance(tokens);
          if (target) show(target);
          else showToast({ message: "That link is no longer in this note." });
        },
        () => {
          if (view.dom.isConnected && view.state.doc === doc)
            showToast({ message: "Couldn’t find that link. This note is too complex to search." });
        },
      );
    }, [view, reveal]);

    const formatContent = useCallback(async () => {
      if (!view) return;

      const oldText = view.state.doc.toString();
      if (!oldText.trim()) return;

      // Prettier and the link comparison run in a worker, so a large note
      // never freezes typing while it formats.
      let result: Awaited<ReturnType<typeof formatInWorker>>;
      try {
        result = await formatInWorker(oldText);
      } catch (error) {
        showFormatError(
          error instanceof WorkerTimeout
            ? "Formatting took too long. The note is unchanged."
            : error instanceof WorkerUnavailable
              ? "Formatting couldn’t run. The note is unchanged. Try again."
              : "Formatting failed. The note is unchanged.",
        );
        return;
      }
      const { formatted } = result;

      if (formatted === oldText) {
        clearFormatError();
        return;
      }

      // If the user typed while prettier was running, discard the result
      if (!view.dom.isConnected || view.state.doc.toString() !== oldText) return;

      // Formatting must never add, drop or retarget a note link.
      if (!result.sameLinks) {
        showFormatError("Formatting skipped because it would change a note link.");
        return;
      }
      clearFormatError();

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
