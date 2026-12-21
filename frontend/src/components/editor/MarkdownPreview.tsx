import { memo, useDeferredValue, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { invoke } from "@tauri-apps/api/core";
import "highlight.js/styles/github.css";
import "./markdown-preview.css";
import { splitMarkdownBlocks } from "../../lib/markdownBlocks";

interface MarkdownPreviewProps {
  content: string;
}

// react-markdown also passes its syntax tree as `node`. Keep it off the DOM.
function ExternalLink({
  node: _node,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
  const handleClick = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (!props.href) return;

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

const remarkPlugins = [remarkGfm];
const rehypePlugins = [rehypeHighlight];
const components = { a: ExternalLink };

// One parsed chunk. Memoized by its source so typing re-renders only the
// chunk being edited, and React can yield between chunks.
const MarkdownBlock = memo(function MarkdownBlock({
  source,
}: {
  source: string;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
    >
      {source}
    </ReactMarkdown>
  );
});

const MarkdownPreview = memo(function MarkdownPreview({
  content,
}: MarkdownPreviewProps) {
  const blocks = useMemo(() => {
    // Key by content so inserting a chunk leaves later chunks untouched.
    const seen = new Map<string, number>();
    return splitMarkdownBlocks(content).map((source) => {
      const n = seen.get(source) ?? 0;
      seen.set(source, n + 1);
      return { key: `${n}:${source}`, source };
    });
  }, [content]);
  return (
    <div className="markdown-preview overflow-y-auto h-full p-6">
      {blocks.map((block) => (
        <MarkdownBlock key={block.key} source={block.source} />
      ))}
    </div>
  );
});

export default MarkdownPreview;

// Renders the latest draft at a lower priority than editor input. Key it by
// note ID so switching notes never shows the previous note's deferred body.
export function DeferredMarkdownPreview({ content }: MarkdownPreviewProps) {
  const deferred = useDeferredValue(content);
  return <MarkdownPreview content={deferred} />;
}
