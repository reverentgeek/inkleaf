import { useEffect, useState } from "react";
import { FileText } from "lucide-react";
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
          <div className="p-3 text-xs text-ink-text-faint">Finding related notes...</div>
        )}
        {!loading && related.length === 0 && (
          <div className="p-3 text-xs text-ink-text-faint">
            {configured === false
              ? "Related notes need Atlas, which isn’t set up."
              : !online
                ? "Related notes aren’t available while Atlas is offline."
                : failed
                  ? "Couldn’t load related notes."
                  : "No related notes found"}
          </div>
        )}
        {related.map((r) => (
          <button
            key={r._id}
            onClick={() => onSelect(r._id)}
            className="w-full text-left p-3 rounded-lg hover:bg-ink-bg-secondary/50 transition-colors"
          >
            <div className="flex items-center gap-2">
              <FileText size={12} className="text-ink-text-faint" />
              <span className="text-sm text-ink-text-tertiary truncate">
                {r.title}
              </span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
