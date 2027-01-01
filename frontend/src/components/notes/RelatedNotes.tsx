import { useEffect, useState } from "react";
import { useAppStore } from "../../stores/appStore";
import { api } from "../../api/client";
import type { SemanticResult } from "../../api/client";

interface RelatedNotesProps {
  noteId: string | null;
  onSelect: (id: string) => void;
}

export default function RelatedNotes({ noteId, onSelect }: RelatedNotesProps) {
  const online = useAppStore((s) => s.syncStatus?.online);
  const configured = useAppStore((s) => s.syncStatus?.configured);
  const [related, setRelated] = useState<SemanticResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!noteId || !online) {
      setLoading(false);
      setRelated([]);
      return;
    }

    let cancelled = false;
    setRelated([]);
    setLoading(true);

    api.semantic
      .related(noteId)
      .then((results) => {
        if (!cancelled && Array.isArray(results)) {
          setRelated(results);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [noteId, online]);

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-y-auto p-2">
        {loading && (
          <div className="px-2 py-1 text-xs text-ink-quiet">Finding related notes…</div>
        )}
        {!loading && related.length === 0 && (
          <div className="px-2 py-1 text-xs text-ink-quiet">
            {configured === false
              ? "Related notes need Atlas, which isn’t set up."
              : !online
                ? "Related notes aren’t available while Atlas is offline."
                : failed
                  ? "Couldn’t load related notes."
                  : "No related notes found."}
          </div>
        )}
        {related.map((r) => (
          <button
            key={r._id}
            onClick={() => onSelect(r._id)}
            className="flex h-7 w-full items-center rounded-lg px-2 text-left transition-colors hover:bg-ink-raised"
          >
            <span className="truncate text-row font-medium text-ink-text">
              {r.title || "Untitled"}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
