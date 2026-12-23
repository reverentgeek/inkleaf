import {
  createContext,
  memo,
  useContext,
  useDeferredValue,
  useMemo,
  useRef,
} from "react";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import { invoke } from "@tauri-apps/api/core";
import { isInternalNoteUrl } from "@inkleaf/note-links";
import "highlight.js/styles/github.css";
import "./markdown-preview.css";
import { groupMarkdownBlocks, splitMarkdownBlocks } from "../../lib/markdownBlocks";
import { rehypeSharedHighlight } from "../../lib/previewHighlight";
import { NOTE_LINK_ELEMENT, remarkInkleaf } from "../../lib/previewLinks";
import { targetInfo } from "../../lib/noteLinks";
import { useAppStore } from "../../stores/appStore";
import type { LinkToken } from "../../lib/linkTypes";

interface MarkdownPreviewProps {
  content: string;
  /**
   * The note whose content this is. Link actions report tokens in it.
   * Without one, or with `readOnly`, unbound and broken links are inert.
   */
  noteId?: string;
  readOnly?: boolean;
  /** Follow a link to an active note, or ask to repair a token. */
  onLinkAction?: (token: LinkToken) => void;
  /** Render as one block. Chunked and whole renders are identical. */
  chunked?: boolean;
}

// react-markdown also passes its syntax tree as `node`. Keep it off the DOM.
function ExternalLink({
  node: _node,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
  const handleClick = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    // Internal URLs never reach an external opener, even if one slips past
    // the tree pass (sanitization already empties them).
    if (!props.href || isInternalNoteUrl(props.href)) return;

    try {
      await invoke("open_external", { url: props.href });
    } catch {
      window.open(props.href, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <a {...props} onClick={handleClick} rel="noopener noreferrer" />
  );
}

interface PreviewLinks {
  noteId?: string;
  readOnly: boolean;
  onLinkAction?: (token: LinkToken) => void;
  /** The rendered content and each chunk's offset in it. */
  content: string;
  bases: Map<string, number>;
}

// Stable objects: blocks read the latest values through the ref, so link
// actions never re-render memoized chunks.
const PreviewLinksContext = createContext<{ current: PreviewLinks } | null>(null);
const ChunkContext = createContext<string>("");

interface HastNode {
  properties?: Record<string, unknown>;
  position?: { start: { offset?: number }; end: { offset?: number } };
}

function NoteLink({
  node,
  children,
}: {
  node?: HastNode;
  children?: React.ReactNode;
}) {
  const links = useContext(PreviewLinksContext);
  const chunk = useContext(ChunkContext);
  const properties = node?.properties ?? {};
  const kind = properties.dataKind as LinkToken["kind"];
  const label = String(properties.dataLabel ?? "");
  const targetId = (properties.dataTarget as string | undefined) ?? null;
  // Primitive selections keep unrelated store updates from re-rendering.
  const targetState = useAppStore((s) =>
    targetId ? targetInfo(s, targetId).state : null,
  );
  const targetTitle = useAppStore((s) =>
    targetId ? targetInfo(s, targetId).title : null,
  );

  const token = (): LinkToken | null => {
    const current = links?.current;
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    if (!current?.noteId || start === undefined || end === undefined) return null;
    const base = current.bases.get(chunk) ?? 0;
    // A chunk's positions skip one leading byte order mark.
    const bom = current.content.charCodeAt(base) === 0xfeff ? 1 : 0;
    const from = base + bom + start;
    const to = base + bom + end;
    return {
      noteId: current.noteId,
      source: current.content,
      start: from,
      end: to,
      literal: current.content.slice(from, to),
      kind,
      label,
      targetId,
    };
  };
  const activate = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const t = token();
    if (t) links?.current.onLinkAction?.(t);
  };
  const readOnly = !links?.current.onLinkAction || links.current.readOnly;

  if (kind === "bound" && targetState === "active") {
    const tip = `Opens “${targetTitle || "Untitled"}”`;
    return (
      <a
        role="link"
        tabIndex={0}
        className="note-link"
        data-note-link="bound"
        aria-label={label || targetTitle || "Untitled"}
        title={tip}
        data-tip={tip}
        onClick={activate}
        onAuxClick={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key === "Enter") activate(e);
        }}
      >
        {children}
      </a>
    );
  }

  const unavailable = kind === "bound";
  const tip =
    kind === "unbound"
      ? `Not linked yet${readOnly ? "" : ": choose a note"}`
      : kind === "malformed"
        ? `Broken note link${readOnly ? "" : ": repair it"}`
        : targetState === "trashed"
          ? `Unavailable: “${targetTitle || "Untitled"}” is in Trash`
          : targetState === "unknown"
            ? "Loading note…"
            : "Unavailable: the linked note is missing";
  const className = `note-link ${
    kind === "unbound" ? "note-link-unbound" : "note-link-unavailable"
  }`;
  const dataState = unavailable ? targetState ?? "missing" : kind;
  if (readOnly)
    return (
      <span
        className={className}
        data-note-link={dataState}
        title={tip}
      >
        {children}
      </span>
    );
  return (
    <button
      type="button"
      className={className}
      data-note-link={dataState}
      aria-label={`${label || "Link"} (${tip})`}
      title={tip}
      data-tip={tip}
      onClick={activate}
    >
      {children}
    </button>
  );
}

const remarkPlugins = [remarkInkleaf] as unknown as NonNullable<
  Options["remarkPlugins"]
>;
const rehypePlugins = [rehypeSharedHighlight] as unknown as NonNullable<
  Options["rehypePlugins"]
>;
const components = {
  a: ExternalLink,
  [NOTE_LINK_ELEMENT]: NoteLink,
} as unknown as Components;

// One parsed group of chunks. Memoized by its source so typing re-renders
// only the group being edited.
const MarkdownBlock = memo(function MarkdownBlock({
  source,
  chunkKey,
}: {
  source: string;
  chunkKey: string;
}) {
  return (
    <ChunkContext.Provider value={chunkKey}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </ChunkContext.Provider>
  );
});

const MarkdownPreview = memo(function MarkdownPreview({
  content,
  noteId,
  readOnly = false,
  onLinkAction,
  chunked = true,
}: MarkdownPreviewProps) {
  const blocks = useMemo(() => {
    // Key by content so inserting a chunk leaves later chunks untouched.
    const seen = new Map<string, number>();
    let offset = 0;
    const sources = chunked ? groupMarkdownBlocks(splitMarkdownBlocks(content)) : [content];
    return sources.map((source) => {
      const n = seen.get(source) ?? 0;
      seen.set(source, n + 1);
      const block = { key: `${n}:${source}`, source, offset };
      // Groups are separated by one line feed.
      offset += source.length + 1;
      return block;
    });
  }, [content, chunked]);
  const links = useRef<PreviewLinks>({
    readOnly,
    content,
    bases: new Map(),
  });
  links.current = {
    noteId,
    readOnly,
    onLinkAction,
    content,
    bases: new Map(blocks.map((b) => [b.key, b.offset])),
  };
  return (
    <PreviewLinksContext.Provider value={links}>
      <div className="markdown-preview overflow-y-auto h-full p-6">
        {blocks.map((block) => (
          <MarkdownBlock key={block.key} source={block.source} chunkKey={block.key} />
        ))}
      </div>
    </PreviewLinksContext.Provider>
  );
});

export default MarkdownPreview;

// Renders the latest draft at a lower priority than editor input. Key it by
// note ID so switching notes never shows the previous note's deferred body.
export function DeferredMarkdownPreview(props: MarkdownPreviewProps) {
  const deferred = useDeferredValue(props.content);
  return <MarkdownPreview {...props} content={deferred} />;
}
