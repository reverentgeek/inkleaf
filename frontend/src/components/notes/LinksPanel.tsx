import { useEffect, useMemo, useRef, useState } from "react";
import { Link2, AlertTriangle, CornerUpLeft, ArrowUpRight } from "lucide-react";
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
    <span className="block truncate text-[11px] text-ink-text-muted">
      {context.before}
      <mark className="rounded-sm bg-ink-accent/20 px-0.5 text-ink-text-secondary">
        {context.text}
      </mark>
      {context.after}
    </span>
  );
}

const problemLabel: Record<LinkProblem, string> = {
  unbound: "Not linked",
  missing: "Missing note",
  trashed: "in Trash",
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
  const setLinkDismissed = useAppStore((s) => s.setLinkDismissed);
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
        outgoing.push({ ...token, title: info.title, state: info.state });
        if (info.state === "trashed" || info.state === "missing")
          attention.push({ ...token, problem: info.state, title: info.title });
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

  return (
    <div className="h-full flex flex-col" data-testid="links-panel">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-ink-border">
        <Link2 size={14} className="text-ink-accent-light" />
        <span className="text-sm font-medium text-ink-text-tertiary">Links</span>
        {indexing && (
          <span role="status" className="ml-auto text-[11px] text-ink-text-faint">
            Indexing…
          </span>
        )}
      </div>
      <div className="flex-1 overflow-y-auto p-2 text-sm">
        <section aria-labelledby="links-attention" className="mb-3">
          <h3
            id="links-attention"
            className="flex items-center gap-1 px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-ink-text-faint"
          >
            <AlertTriangle size={11} />
            Needs attention
            <span className="ml-auto font-normal">
              {attention.length - leftUnresolved.length + (tooLarge ? 1 : 0)}
            </span>
          </h3>
          {tooLarge && (
            <p className="px-2 py-1 text-xs text-ink-text-muted" data-testid="links-too-large">
              Too large to index. Links from this note don’t appear as backlinks
              in other notes until it gets smaller.
            </p>
          )}
          {scan.status === "too-large" && (
            <p className="px-2 py-1 text-xs text-ink-text-muted">
              Too large to check links while editing.
            </p>
          )}
          {scan.status === "error" && (
            <p className="px-2 py-1 text-xs text-ink-text-muted">
              Couldn’t check the links in this note.
            </p>
          )}
          {scan.status === "ready" && visibleAttention.length === 0 && !tooLarge && (
            <p className="px-2 py-1 text-xs text-ink-text-faint">Nothing to fix.</p>
          )}
          {leftUnresolved.length > 0 && (
            <PanelButton
              aria-pressed={showDismissed}
              onClick={() => setShowDismissed((v) => !v)}
            >
              {showDismissed
                ? "Hide links left unresolved"
                : `Show ${leftUnresolved.length} left unresolved`}
            </PanelButton>
          )}
          <ul>
            {visibleAttention.slice(0, shown.attention).map((t) => (
              <li
                key={keyOf(t)}
                className="rounded-lg px-2 py-1.5 hover:bg-ink-bg-secondary/40"
                data-testid="attention-item"
              >
                <div className="flex items-center gap-2">
                  <span className="truncate text-ink-text-secondary">
                    {t.label || t.title || "Link"}
                  </span>
                  <span className="ml-auto shrink-0 rounded bg-ink-bg-secondary px-1.5 text-[10px] text-ink-text-muted">
                    {problemLabel[t.problem]}
                  </span>
                </div>
                {t.problem === "malformed" ? (
                  <code className="block truncate text-[11px] text-ink-text-muted">
                    {t.literal}
                  </code>
                ) : (
                  <Excerpt context={t.context} />
                )}
                <div className="mt-1 flex flex-wrap gap-1">
                  <PanelButton
                    onClick={() => setLinkRequest({ token: asToken(t), problem: t.problem })}
                  >
                    Choose existing…
                  </PanelButton>
                  {t.problem !== "trashed" && (
                    <PanelButton
                      onClick={() =>
                        setLinkRequest({ token: asToken(t), problem: t.problem, create: true })
                      }
                    >
                      Create and link…
                    </PanelButton>
                  )}
                  {t.problem === "trashed" && t.targetId && (
                    <PanelButton
                      onClick={() => {
                        const state = useAppStore.getState();
                        state.setSidebarView("trash");
                        state.setActiveNoteId(t.targetId);
                      }}
                    >
                      Open in Trash
                    </PanelButton>
                  )}
                  <PanelButton onClick={() => revealToken(asToken(t))}>Show</PanelButton>
                  {dismissed.has(keyOf(t)) ? (
                    <PanelButton onClick={() => setLinkDismissed(keyOf(t), false)}>
                      Needs attention
                    </PanelButton>
                  ) : (
                    <PanelButton onClick={() => setLinkDismissed(keyOf(t), true)}>
                      Leave unresolved
                    </PanelButton>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {visibleAttention.length > shown.attention && (
            <PanelButton
              onClick={() =>
                setShown((v) => ({ ...v, attention: v.attention + LIST_PAGE * 5 }))
              }
            >
              Show more ({visibleAttention.length - shown.attention})
            </PanelButton>
          )}
        </section>

        <section aria-labelledby="links-outgoing" className="mb-3">
          <h3
            id="links-outgoing"
            className="flex items-center gap-1 px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-ink-text-faint"
          >
            <ArrowUpRight size={11} />
            Outgoing
            <span className="ml-auto font-normal">{outgoing.length}</span>
          </h3>
          {scan.status === "scanning" && outgoing.length === 0 && (
            <p className="px-2 py-1 text-xs text-ink-text-faint">Checking links…</p>
          )}
          {scan.status === "ready" && outgoing.length === 0 && (
            <p className="px-2 py-1 text-xs text-ink-text-faint">
              No links yet. Type [[ in the editor to link a note.
            </p>
          )}
          <ul>
            {outgoing.slice(0, shown.outgoing).map((t) => {
              const active = t.state === "active";
              return (
                <li key={`${t.ordinal}:${t.start}`} className="flex items-start gap-1">
                  <button
                    className="min-w-0 flex-1 rounded-lg px-2 py-1 text-left hover:bg-ink-bg-secondary/50 outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60"
                    aria-label={
                      active
                        ? `Open “${t.title || "Untitled"}” (link text “${t.label}”)`
                        : `Repair “${t.label}” (${problemLabel[t.state as LinkProblem] ?? "unavailable"})`
                    }
                    onClick={() => {
                      if (active && t.targetId) {
                        onFollow?.();
                        followLink(t.targetId);
                      } else
                        setLinkRequest({
                          token: asToken(t),
                          problem: t.state === "trashed" ? "trashed" : "missing",
                        });
                    }}
                  >
                    <span
                      className={`block truncate ${active ? "text-ink-accent-light" : "text-ink-danger-light line-through"}`}
                    >
                      {t.label}
                    </span>
                    {active && t.title !== t.label && (
                      <span className="block truncate text-[11px] text-ink-text-muted">
                        → {t.title || "Untitled"}
                      </span>
                    )}
                    {!active && (
                      <span className="block text-[11px] text-ink-text-muted">
                        {t.state === "trashed" ? "in Trash" : t.state === "unknown" ? "Loading…" : "Missing note"}
                      </span>
                    )}
                  </button>
                  <PanelButton
                    title="Show in the note"
                    aria-label={`Show “${t.label}” in the note`}
                    onClick={() => revealToken(asToken(t))}
                  >
                    Show
                  </PanelButton>
                </li>
              );
            })}
          </ul>
          {outgoing.length > shown.outgoing && (
            <PanelButton
              onClick={() =>
                setShown((v) => ({ ...v, outgoing: v.outgoing + LIST_PAGE * 5 }))
              }
            >
              Show more ({outgoing.length - shown.outgoing})
            </PanelButton>
          )}
        </section>

        <section aria-labelledby="links-backlinks">
          <h3
            id="links-backlinks"
            className="flex items-center gap-1 px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-ink-text-faint"
          >
            <CornerUpLeft size={11} />
            Backlinks
            <span className="ml-auto font-normal">
              {response ? response.backlinkCount : ""}
            </span>
          </h3>
          <p className="px-2 pb-1 text-[11px] text-ink-text-faint">
            Based on saved notes
            {response && response.backlinkOccurrenceCount > response.backlinkCount
              ? ` · ${response.backlinkOccurrenceCount} links`
              : ""}
          </p>
          {saved.error === "not-found" && (
            <p className="px-2 py-1 text-xs text-ink-text-faint">
              Backlinks appear once this note is saved.
            </p>
          )}
          {saved.error === "failed" && !response && (
            <p className="px-2 py-1 text-xs text-ink-text-faint">
              Couldn’t load backlinks. Check the local server.
            </p>
          )}
          {response && response.backlinks.length === 0 && (
            <p className="px-2 py-1 text-xs text-ink-text-faint">No notes link here.</p>
          )}
          <ul>
            {response?.backlinks.map((group) => (
              <li key={group.sourceId} className="mb-1" data-testid="backlink-group">
                <div className="flex items-center gap-2 px-2 pt-1">
                  <button
                    className="min-w-0 truncate text-left text-ink-text-secondary hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60 rounded"
                    onClick={() => {
                      onFollow?.();
                      setActiveNoteId(group.sourceId);
                    }}
                  >
                    {group.title || "Untitled"}
                  </button>
                  <span
                    className="ml-auto shrink-0 rounded bg-ink-bg-secondary px-1.5 text-[10px] text-ink-text-muted"
                    aria-label={`${group.count} ${group.count === 1 ? "link" : "links"}`}
                  >
                    {group.count}
                  </span>
                </div>
                <ul>
                  {group.occurrences.map((o) => (
                    <li key={o.ordinal}>
                      <button
                        className="w-full rounded px-2 py-0.5 text-left hover:bg-ink-bg-secondary/50 outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60"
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
                    <li className="px-2 text-[11px] text-ink-text-faint">
                      and {group.count - group.occurrences.length} more
                    </li>
                  )}
                </ul>
              </li>
            ))}
          </ul>
          {saved.canLoadMore && (
            <PanelButton onClick={saved.loadMore}>Show more backlinks</PanelButton>
          )}
        </section>
      </div>
    </div>
  );
}

function PanelButton(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-ink-accent-light hover:bg-ink-bg-secondary outline-none focus-visible:ring-2 focus-visible:ring-ink-accent/60"
    />
  );
}
