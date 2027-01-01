import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { TextButton } from "../ui";
import { useAppStore } from "../../stores/appStore";
import { api, type LinkContext, type NoteLinksResponse } from "../../api/client";
import {
  scanInWorker,
  WorkerSuperseded,
  WorkerTimeout,
} from "../../lib/workerClient";
import type { ScannedToken } from "../../lib/linkScan";
import { followLink, revealToken, targetInfo } from "../../lib/noteLinks";
import type { LinkProblem, LinkToken } from "../../lib/linkTypes";
import { dismissedLinkKey } from "../../lib/preferences";

const BACKLINK_PAGE = 50;
const MAX_BACKLINKS = 500;
const SCAN_DELAY_MS = 250;
const REFRESH_DELAY_MS = 300;
const POLL_MS = 1000;
const MAX_POLLS = 30;
// Long notes can hold thousands of links. Render a page at a time.
const LIST_PAGE = 100;

interface ScanState {
  status: "scanning" | "ready" | "too-large" | "error";
  tokens: ScannedToken[];
  /** The text the tokens' ranges refer to. */
  source: string;
}

// Outgoing links come from the draft the author sees, parsed off the main
// thread. Results for an older text or another note are never shown.
function useDraftLinks(noteId: string, text: string): ScanState {
  const [result, setResult] = useState<{
    noteId: string;
    state: ScanState;
  } | null>(null);
  const lastNote = useRef(noteId);
  useEffect(() => {
    let cancelled = false;
    const switched = lastNote.current !== noteId;
    lastNote.current = noteId;
    const timer = setTimeout(
      () => {
        scanInWorker(text).then(
          (scan) => {
            if (!cancelled)
              setResult({ noteId, state: { status: "ready", tokens: scan.tokens, source: text } });
          },
          (error) => {
            // A newer scan replaced this one; its result will follow.
            if (cancelled || error instanceof WorkerSuperseded) return;
            setResult({
                noteId,
                state: {
                  status: error instanceof WorkerTimeout ? "too-large" : "error",
                  tokens: [],
                  source: text,
                },
              });
          },
        );
      },
      switched ? 0 : SCAN_DELAY_MS,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [noteId, text]);
  if (!result || result.noteId !== noteId) return { status: "scanning", tokens: [], source: "" };
  return result.state;
}

// Backlinks and index state from the saved notes. Refreshes after any
// acknowledged save, import, restore, deletion or sync revision, and when
// the index revision changes. Polls a bounded number of times while
// indexing is pending. A note switch cancels the request in flight.
function useSavedLinks(noteId: string) {
  const notes = useAppStore((s) => s.notes);
  const trash = useAppStore((s) => s.trashNotes);
  const syncRevision = useAppStore((s) => s.syncStatus?.revision);
  const [limit, setLimit] = useState(BACKLINK_PAGE);
  const [indexRevision, setIndexRevision] = useState<number | null>(null);
  const [pending, setPending] = useState(0);
  const [data, setData] = useState<{
    noteId: string;
    response: NoteLinksResponse | null;
    error: "not-found" | "failed" | null;
  } | null>(null);
  const lastNote = useRef(noteId);

  useEffect(() => {
    if (lastNote.current !== noteId) {
      lastNote.current = noteId;
      setLimit(BACKLINK_PAGE);
    }
  }, [noteId]);

  useEffect(() => {
    const controller = new AbortController();
    const first = data?.noteId !== noteId;
    const timer = setTimeout(
      () => {
        api.links
          .forNote(
            noteId,
            { backlinkLimit: limit, backlinkOffset: 0 },
            controller.signal,
          )
          .then(
            (response) => setData({ noteId, response, error: null }),
            (error) => {
              if (controller.signal.aborted) return;
              setData((current) => ({
                noteId,
                response: current?.noteId === noteId ? current.response : null,
                error: (error as { status?: number }).status === 404 ? "not-found" : "failed",
              }));
            },
          );
      },
      first ? 0 : REFRESH_DELAY_MS,
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // `data` is read only to tell a first load from a refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId, limit, notes, trash, syncRevision, indexRevision]);

  // Watch the index after every load until nothing is pending, then stop.
  const response = data?.noteId === noteId ? data.response : null;
  useEffect(() => {
    if (!response) return;
    const controller = new AbortController();
    let polls = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const status = await api.links.status(controller.signal);
        setPending(status.pending);
        if (status.revision !== response.index.revision) {
          setIndexRevision(status.revision);
          return;
        }
        if (status.pending > 0 && ++polls < MAX_POLLS)
          timer = setTimeout(poll, POLL_MS);
      } catch {
        // Offline from Express: the next invalidation tries again.
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [response]);

  return {
    response,
    error: data?.noteId === noteId ? data.error : null,
    pending,
    loadMore: () => setLimit((l) => Math.min(MAX_BACKLINKS, l + BACKLINK_PAGE)),
    canLoadMore: !!response?.backlinkNextOffset && limit < MAX_BACKLINKS,
  };
}

function Excerpt({ context }: { context: LinkContext | null }) {
  if (!context) return null;
  return (
    <span className="block truncate text-xs text-ink-quiet">
      {context.before}
      <mark className="rounded-sm bg-ink-mark px-0.5 text-ink-text">
        {context.text}
      </mark>
      {context.after}
    </span>
  );
}

const problemLabel: Record<LinkProblem, string> = {
  unbound: "Not linked",
  missing: "Missing note",
  trashed: "In Trash",
  malformed: "Broken link",
};

interface Props {
  noteId: string;
  /** The text the author sees: the draft when there is one. */
  markdown: string;
  /** True while the open note is still a draft that SQLite never saved. */
  onFollow?: () => void;
}

export default function LinksPanel({ noteId, markdown, onFollow }: Props) {
  const scan = useDraftLinks(noteId, markdown);
  const saved = useSavedLinks(noteId);
  const setLinkRequest = useAppStore((s) => s.setLinkRequest);
  const requestReveal = useAppStore((s) => s.requestReveal);
  const setActiveNoteId = useAppStore((s) => s.setActiveNoteId);
  const dismissedKeys = useAppStore((s) => s.dismissedLinks);
  const dismissed = useMemo(() => new Set(dismissedKeys), [dismissedKeys]);
  const [showDismissed, setShowDismissed] = useState(false);
  const [shown, setShown] = useState({ attention: LIST_PAGE, outgoing: LIST_PAGE });
  useEffect(() => {
    setShowDismissed(false);
    setShown({ attention: LIST_PAGE, outgoing: LIST_PAGE });
  }, [noteId]);
  // Re-render when targets are renamed, trashed, restored or purged.
  const notes = useAppStore((s) => s.notes);
  const trash = useAppStore((s) => s.trashNotes);
  const drafts = useAppStore((s) => s.drafts);
  const loaded = useAppStore((s) => s.notesLoaded);

  const { outgoing, attention } = useMemo(() => {
    const state = { ...useAppStore.getState(), notes, trashNotes: trash, drafts, notesLoaded: loaded };
    const outgoing: Array<ScannedToken & { title: string | null; state: string }> = [];
    const attention: Array<ScannedToken & { problem: LinkProblem; title: string | null }> = [];
    for (const token of scan.tokens) {
      if (token.kind === "bound" && token.targetId) {
        const info = targetInfo(state, token.targetId);
        // Each link is listed once: here if it works, or under Needs attention.
        if (info.state === "trashed" || info.state === "missing")
          attention.push({ ...token, problem: info.state, title: info.title });
        else outgoing.push({ ...token, title: info.title, state: info.state });
      } else {
        attention.push({
          ...token,
          problem: token.kind === "unbound" ? "unbound" : "malformed",
          title: null,
        });
      }
    }
    return { outgoing, attention };
  }, [scan.tokens, notes, trash, drafts, loaded]);

  const asToken = (t: ScannedToken): LinkToken => ({
    source: scan.source,
    noteId,
    start: t.start,
    end: t.end,
    literal: t.literal,
    kind: t.kind,
    label: t.label,
    targetId: t.targetId,
  });
  // "Leave unresolved" is remembered per device by source note and link
  // text (with which repeat of that text it is), so an edit brings it back.
  const keys = useMemo(() => {
    const repeats = new Map<string, number>();
    return new Map(
      attention.map((t) => {
        const n = repeats.get(t.literal) ?? 0;
        repeats.set(t.literal, n + 1);
        return [t, dismissedLinkKey(noteId, t.literal, n)] as const;
      }),
    );
  }, [attention, noteId]);
  const keyOf = (t: ScannedToken) => keys.get(t as (typeof attention)[number]) ?? "";
  const leftUnresolved = attention.filter((t) => dismissed.has(keyOf(t)));
  const visibleAttention = showDismissed
    ? attention
    : attention.filter((t) => !dismissed.has(keyOf(t)));

  const response = saved.response;
  const tooLarge = response?.index.state === "too_large";
  const indexing =
    response && (response.index.state === "pending" || saved.pending > 0);

  const toFix = attention.length - leftUnresolved.length + (tooLarge ? 1 : 0);
  const needsAttention =
    attention.length > 0 ||
    tooLarge ||
    scan.status === "too-large" ||
    scan.status === "error";

  return (
    <div
      className="h-full flex flex-col"
      data-testid="links-panel"
      data-scan={scan.status}
    >
      <div className="flex-1 overflow-y-auto px-2 pb-2">
        {/* Hidden when there is nothing to fix. */}
        {needsAttention && (
          <section aria-labelledby="links-attention" className="mb-4">
            <h3
              id="links-attention"
              className="flex h-6 items-center px-2 text-xs font-semibold text-ink-quiet"
            >
              Needs attention
              {toFix > 0 && <span className="ml-auto font-normal">{toFix}</span>}
            </h3>
            {tooLarge && (
              <p className="px-2 py-1 text-xs text-ink-quiet" data-testid="links-too-large">
                Too large to index. Links from this note don’t appear as backlinks
                in other notes until it gets smaller.
              </p>
            )}
            {scan.status === "too-large" && (
              <p className="px-2 py-1 text-xs text-ink-quiet">
                Too large to check links while editing.
              </p>
            )}
            {scan.status === "error" && (
              <p className="px-2 py-1 text-xs text-ink-quiet">
                Couldn’t check the links in this note.
              </p>
            )}
            {leftUnresolved.length > 0 && (
              <TextButton
                aria-pressed={showDismissed}
                onClick={() => setShowDismissed((v) => !v)}
              >
                {showDismissed
                  ? "Hide links left unresolved"
                  : `Show ${leftUnresolved.length} left unresolved`}
              </TextButton>
            )}
            <ul>
              {visibleAttention.slice(0, shown.attention).map((t) => (
                <li key={keyOf(t)} data-testid="attention-item">
                  <button
                    aria-haspopup="dialog"
                    title={
                      t.problem === "malformed" || !t.context
                        ? t.literal
                        : `${t.context.before}${t.context.text}${t.context.after}`
                    }
                    onClick={() =>
                      setLinkRequest({
                        token: asToken(t),
                        problem: t.problem,
                        dismissKey: keyOf(t),
                      })
                    }
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-ink-raised"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-row font-medium text-ink-text">
                        {t.label || t.title || "Link"}
                      </span>
                      <span className="block text-xs text-ink-quiet">
                        {problemLabel[t.problem]}
                      </span>
                    </span>
                    <ChevronRight size={14} className="shrink-0 text-ink-quiet" />
                  </button>
                </li>
              ))}
            </ul>
            {visibleAttention.length > shown.attention && (
              <TextButton
                onClick={() =>
                  setShown((v) => ({ ...v, attention: v.attention + LIST_PAGE * 5 }))
                }
              >
                Show more ({visibleAttention.length - shown.attention})
              </TextButton>
            )}
          </section>
        )}

        <section
          aria-labelledby="links-outgoing"
          className="mb-4"
          // Every link is listed above, so there is nothing to say here.
          hidden={scan.status === "ready" && outgoing.length === 0 && attention.length > 0}
        >
          <h3
            id="links-outgoing"
            className="flex h-6 items-center px-2 text-xs font-semibold text-ink-quiet"
          >
            Outgoing
          </h3>
          {scan.status === "scanning" && outgoing.length === 0 && (
            <p className="px-2 py-1 text-xs text-ink-quiet">Checking links…</p>
          )}
          {scan.status === "ready" && outgoing.length === 0 && attention.length === 0 && (
            <p className="px-2 py-1 text-xs text-ink-quiet">
              No links yet. Type [[ in the editor to link a note.
            </p>
          )}
          <ul>
            {outgoing.slice(0, shown.outgoing).map((t) => {
              const active = t.state === "active";
              return (
                <li key={`${t.ordinal}:${t.start}`} className="flex items-center gap-1">
                  <button
                    className="min-w-0 flex-1 rounded-lg px-2 py-1 text-left enabled:hover:bg-ink-raised"
                    aria-label={`Open “${t.title || "Untitled"}” (link text “${t.label}”)`}
                    disabled={!active}
                    onClick={() => {
                      if (!t.targetId) return;
                      onFollow?.();
                      followLink(t.targetId);
                    }}
                  >
                    <span className="block truncate text-row font-medium text-ink-accent-text">{t.label}</span>
                    {active && t.title !== t.label && (
                      <span className="block truncate text-xs text-ink-quiet">
                        → {t.title || "Untitled"}
                      </span>
                    )}
                    {!active && (
                      <span className="block text-xs text-ink-quiet">
                        Loading…
                      </span>
                    )}
                  </button>
                  <TextButton
                    className="mr-1"
                    title="Show in the note"
                    aria-label={`Show “${t.label}” in the note`}
                    onClick={() => revealToken(asToken(t))}
                  >
                    Show
                  </TextButton>
                </li>
              );
            })}
          </ul>
          {outgoing.length > shown.outgoing && (
            <TextButton
              onClick={() =>
                setShown((v) => ({ ...v, outgoing: v.outgoing + LIST_PAGE * 5 }))
              }
            >
              Show more ({outgoing.length - shown.outgoing})
            </TextButton>
          )}
        </section>

        <section aria-labelledby="links-backlinks">
          <h3
            id="links-backlinks"
            title="Based on saved notes"
            className="flex h-6 items-center px-2 text-xs font-semibold text-ink-quiet"
          >
            Backlinks
            {indexing && (
              <span role="status" className="ml-auto font-normal">
                Indexing…
              </span>
            )}
            <span className={`font-normal ${indexing ? "" : "ml-auto"}`}>
              {response ? response.backlinkCount : ""}
            </span>
          </h3>
          {saved.error === "not-found" && (
            <p className="px-2 py-1 text-xs text-ink-quiet">
              Backlinks appear once this note is saved.
            </p>
          )}
          {saved.error === "failed" && !response && (
            <p className="px-2 py-1 text-xs text-ink-quiet">
              Couldn’t load backlinks. Check the local server.
            </p>
          )}
          {response && response.backlinks.length === 0 && (
            <p className="px-2 py-1 text-xs text-ink-quiet">No notes link here.</p>
          )}
          <ul>
            {response?.backlinks.map((group) => (
              <li key={group.sourceId} className="mb-1" data-testid="backlink-group">
                <div className="flex items-center gap-2 px-2 pt-1">
                  <button
                    className="min-w-0 truncate rounded-sm text-left text-row font-medium text-ink-text hover:underline"
                    onClick={() => {
                      onFollow?.();
                      setActiveNoteId(group.sourceId);
                    }}
                  >
                    {group.title || "Untitled"}
                  </button>
                  {group.count > 1 && (
                    <span
                      className="ml-auto shrink-0 text-xs text-ink-quiet"
                      aria-label={`${group.count} links`}
                    >
                      {group.count}
                    </span>
                  )}
                </div>
                <ul>
                  {group.occurrences.map((o) => (
                    <li key={o.ordinal}>
                      <button
                        className="w-full rounded-lg px-2 py-1 text-left hover:bg-ink-raised"
                        aria-label={`Show “${o.label}” in “${group.title || "Untitled"}”`}
                        onClick={() => {
                          onFollow?.();
                          // The source opens, then its editor revalidates
                          // the occurrence and relocates it if it moved.
                          requestReveal({
                            noteId: group.sourceId,
                            start: o.start,
                            end: o.end,
                            label: o.label,
                            targetId: noteId,
                            kind: "bound",
                          });
                          setActiveNoteId(group.sourceId);
                        }}
                      >
                        <Excerpt context={o.context} />
                      </button>
                    </li>
                  ))}
                  {group.count > group.occurrences.length && (
                    <li className="px-2 text-xs text-ink-quiet">
                      and {group.count - group.occurrences.length} more
                    </li>
                  )}
                </ul>
              </li>
            ))}
          </ul>
          {saved.canLoadMore && (
            <TextButton onClick={saved.loadMore}>Show more backlinks</TextButton>
          )}
        </section>
      </div>
    </div>
  );
}
