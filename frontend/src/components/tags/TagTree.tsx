import { useMemo } from "react";
import { ChevronRight, ChevronDown, Hash } from "lucide-react";
import type { Note } from "../../api/client";

interface TagNode {
  name: string;
  fullPath: string;
  children: TagNode[];
  noteCount: number;
}

function buildTree(notes: Note[]): TagNode[] {
  const tagCounts = new Map<string, number>();

  for (const note of notes) {
    for (const tag of note.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }

  const root: TagNode[] = [];
  const nodeMap = new Map<string, TagNode>();

  // Sort tags so parents are created before children
  const allTags = [...tagCounts.keys()].sort();

  for (const tag of allTags) {
    const segments = tag.split("/");
    let currentPath = "";
    let parentChildren = root;

    for (let i = 0; i < segments.length; i++) {
      currentPath = i === 0 ? segments[i] : `${currentPath}/${segments[i]}`;
      let node = nodeMap.get(currentPath);

      if (!node) {
        node = {
          name: segments[i],
          fullPath: currentPath,
          children: [],
          noteCount: 0,
        };
        nodeMap.set(currentPath, node);
        parentChildren.push(node);
      }

      parentChildren = node.children;
    }
  }

  // Calculate counts: each node's count includes descendants
  function countNotes(node: TagNode): number {
    let count = tagCounts.get(node.fullPath) || 0;
    for (const child of node.children) {
      count += countNotes(child);
    }
    node.noteCount = count;
    return count;
  }

  for (const node of root) {
    countNotes(node);
  }

  return root;
}

interface TagTreeProps {
  notes: Note[];
  activeTag: string | null;
  expandedPaths: string[];
  onSelectTag: (tag: string | null) => void;
  onToggleExpand: (path: string) => void;
}

export default function TagTree({
  notes,
  activeTag,
  expandedPaths,
  onSelectTag,
  onToggleExpand,
}: TagTreeProps) {
  const tree = useMemo(() => buildTree(notes), [notes]);

  return (
    <div className="flex flex-col px-2 pb-2">
      {tree.map((node) => (
        <TagNodeRow
          key={node.fullPath}
          node={node}
          depth={0}
          activeTag={activeTag}
          expandedPaths={expandedPaths}
          onSelectTag={onSelectTag}
          onToggleExpand={onToggleExpand}
        />
      ))}
    </div>
  );
}

interface TagNodeRowProps {
  node: TagNode;
  depth: number;
  activeTag: string | null;
  expandedPaths: string[];
  onSelectTag: (tag: string | null) => void;
  onToggleExpand: (path: string) => void;
}

function TagNodeRow({
  node,
  depth,
  activeTag,
  expandedPaths,
  onSelectTag,
  onToggleExpand,
}: TagNodeRowProps) {
  const hasChildren = node.children.length > 0;
  const isExpanded = expandedPaths.includes(node.fullPath);
  const isActive = activeTag === node.fullPath;
  // The active tag is hidden inside this collapsed branch — tint the row so
  // the filter doesn't visually disappear.
  const hidesActiveTag =
    !isExpanded &&
    activeTag !== null &&
    activeTag.startsWith(node.fullPath + "/");

  const handleSelect = () => onSelectTag(isActive ? null : node.fullPath);

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-current={isActive ? "true" : undefined}
        onClick={handleSelect}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleSelect();
          }
        }}
        title={isActive ? "Show all notes" : node.fullPath}
        className={`flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-lg pr-2 text-row transition-colors ${
          isActive
            ? "bg-ink-selected text-ink-accent-text"
            : hidesActiveTag
              ? "text-ink-accent-text hover:bg-ink-raised"
              : "text-ink-body hover:bg-ink-raised"
        }`}
        style={{ paddingLeft: `${depth * 12}px` }}
      >
        {/* Expand/collapse toggle */}
        {hasChildren ? (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand(node.fullPath);
            }}
            aria-expanded={isExpanded}
            aria-label={isExpanded ? "Collapse" : "Expand"}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-ink-quiet hover:text-ink-text"
          >
            {isExpanded ? (
              <ChevronDown size={14} />
            ) : (
              <ChevronRight size={14} />
            )}
          </button>
        ) : (
          <span className="flex w-6 shrink-0 justify-center">
            <Hash size={14} className="text-ink-quiet" />
          </span>
        )}

        {/* Tag name */}
        <span className="flex-1 text-left truncate">{node.name}</span>

        {/* Count */}
        <span className="shrink-0 text-xs tabular-nums text-ink-quiet">
          {node.noteCount}
        </span>
      </div>

      {/* Children */}
      {hasChildren && isExpanded && (
        node.children.map((child) => (
          <TagNodeRow
            key={child.fullPath}
            node={child}
            depth={depth + 1}
            activeTag={activeTag}
            expandedPaths={expandedPaths}
            onSelectTag={onSelectTag}
            onToggleExpand={onToggleExpand}
          />
        ))
      )}
    </>
  );
}
