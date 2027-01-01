import React, { useId, useState } from "react";
import { Command } from "cmdk";
import { ChevronDown, Search, Waypoints } from "lucide-react";
import type { SearchResult } from "../../api/client";
import { TextButton } from "../ui";

interface SearchResultsProps {
  results: SearchResult[];
  onSelect: (id: string) => void;
}

function renderHighlights(
  highlights: SearchResult["highlights"],
): React.ReactElement | null {
  if (!highlights || highlights.length === 0) return null;

  // Atlas returns a highlight per matching passage, and the first one doesn't
  // always contain a marked term. Prefer a passage that does.
  const best =
    highlights.find((h) => h.texts.some((t) => t.type === "hit")) ??
    highlights[0];

  return (
    <p className="mt-0.5 text-xs text-ink-quiet wrap-anywhere">
      {best.texts.map((t, i) =>
        t.type === "hit" ? (
          <mark
            key={i}
            className="rounded-sm bg-ink-mark px-0.5 text-ink-text"
          >
            {t.value}
          </mark>
        ) : (
          <span key={i}>{t.value}</span>
        ),
      )}
    </p>
  );
}

// Shows which retrievers found the note, so a hybrid result is legible: keyword
// match, semantic match, or both. Absent when the backend answered text-only.
function renderMatchedBy(
  matchedBy: SearchResult["matchedBy"],
): React.ReactElement | null {
  if (!matchedBy || matchedBy.length === 0) return null;

  return (
    <span className="flex items-center gap-1 shrink-0 text-ink-quiet">
      {matchedBy.includes("text") && (
        <span title="Keyword match">
          <Search size={14} />
        </span>
      )}
      {matchedBy.includes("vector") && (
        <span title="Semantic match">
          <Waypoints size={14} />
        </span>
      )}
    </span>
  );
}

function Explanation({ result }: { result: SearchResult }) {
  const info = result.explanation;
  if (!info) return null;
  if (info.engine === "local") {
    return (
      <p>
        SQLite ranks keyword matches in the title, Markdown and tags using BM25.
      </p>
    );
  }
  if (info.engine === "atlas") {
    return (
      <p>
        Atlas Search ranks title and Markdown matches by relevance, including
        close spellings.
      </p>
    );
  }
  if (!info.contributions?.length) {
    return (
      <p>
        Hybrid search combined the rankings. A verified breakdown is unavailable
        for this result.
      </p>
    );
  }
  return (
    <>
      <p className="mb-2">Each match contributes weight ÷ (rank + 60).</p>
      <dl className="space-y-1">
        {info.contributions.map(({ pipeline, rank, weight, contribution }) => (
          <div
            key={pipeline}
            className="flex flex-wrap justify-between gap-x-3"
          >
            <dt>
              {pipeline === "text" ? "Keyword" : "Semantic"}, rank {rank}
            </dt>
            <dd className="font-mono tabular-nums">
              {weight} ÷ ({rank} + 60) = {contribution.toFixed(6)}
            </dd>
          </div>
        ))}
        <div className="flex justify-between gap-3 border-t border-ink-line pt-1 font-semibold text-ink-text">
          <dt>Combined score</dt>
          <dd className="font-mono tabular-nums">{result.score.toFixed(6)}</dd>
        </div>
      </dl>
    </>
  );
}

export default function SearchResults({
  results,
  onSelect,
}: SearchResultsProps) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const prefix = useId();
  if (results.length === 0) return null;

  return (
    <div className="flex flex-col gap-0.5">
      {results.map((r) => {
        const open = expanded === r._id;
        const id = prefix + r._id;
        return (
          <div key={r._id}>
            <div className="flex items-center gap-1">
              <Command.Item
                value={r._id}
                onSelect={() => onSelect(r._id)}
                className="min-w-0 flex-1 cursor-pointer rounded-lg px-2 py-1 text-left transition-colors hover:bg-ink-raised data-[selected=true]:bg-ink-selected"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-row font-medium text-ink-text">
                    {r.title || "Untitled"}
                  </span>
                  {renderMatchedBy(r.matchedBy)}
                </div>
                {renderHighlights(r.highlights)}
              </Command.Item>
              {r.explanation && (
                <TextButton
                  aria-label={`Why this result? ${r.title || "Untitled"}`}
                  aria-expanded={open}
                  aria-controls={open ? id : undefined}
                  onKeyDown={(event) => event.stopPropagation()}
                  onClick={() => setExpanded(open ? null : r._id)}
                >
                  Why?{" "}
                  <ChevronDown size={14} className={open ? "rotate-180" : ""} />
                </TextButton>
              )}
            </div>
            {open && r.explanation && (
              <div
                id={id}
                className="mx-2 mb-2 mt-1 text-xs"
              >
                <Explanation result={r} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
