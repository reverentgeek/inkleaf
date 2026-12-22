import type {
  LibraryExportJob,
  LibraryExportPreflight,
  LibraryExportPage,
} from "@inkleaf/library-archive";

const API_BASE =
  (import.meta.env.VITE_API_URL || "http://localhost:3001") + "/api";

async function response(
  path: string,
  options?: RequestInit,
): Promise<Response> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw Object.assign(new Error(err.error || "Request failed"), {
      status: res.status,
      code: typeof err.code === "string" ? err.code : undefined,
    });
  }
  return res;
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  return (await response(path, options)).json();
}

export interface SearchFilters {
  tags?: string;
  from?: string;
  through?: string;
}

// Date controls use local calendar days. Advance the calendar instead of
// adding 24 hours so daylight saving transitions include the whole last day.
function searchParams(q: string, filters: SearchFilters) {
  const params = new URLSearchParams({ q });
  if (filters.tags?.trim()) params.set("tags", filters.tags.trim());
  if (filters.from) {
    params.set(
      "modifiedFrom",
      new Date(filters.from + "T00:00:00").toISOString(),
    );
  }
  if (filters.through) {
    const before = new Date(filters.through + "T00:00:00");
    before.setDate(before.getDate() + 1);
    params.set("modifiedBefore", before.toISOString());
  }
  return params;
}

// Only these public status codes can become user-facing diagnostics.
const fallbackMessages = new Map([
  ["offline", "Offline · Searching local notes by keyword"],
  ["no-provider", "Keyword search · Semantic search isn’t configured"],
  ["hybrid-unavailable", "Keyword search · Semantic search is unavailable"],
  ["atlas-unavailable", "Local keyword search · Atlas Search is unavailable"],
]);

export interface Note {
  _id: string;
  title: string;
  markdown: string;
  tags: string[];
  notebookId: string;
  createdAt: string;
  updatedAt: string;
  // Set (ISO string) while the note is in the trash; null/absent when active.
  deletedAt?: string | null;
}

export interface NoteRevisionSummary {
  id: string;
  updatedAt: string;
  capturedAt: string;
  source: "edit" | "sync" | "restore";
  title: string;
}

export interface NoteRevision extends NoteRevisionSummary {
  markdown: string;
  tags: string[];
  notebookId: string;
}

export interface SearchHighlight {
  path: string;
  texts: Array<{ value: string; type: "hit" | "text" }>;
}

export interface SearchExplanation {
  engine: "hybrid" | "atlas" | "local";
  contributions?: Array<{
    pipeline: "text" | "vector";
    rank: number;
    weight: number;
    contribution: number;
  }>;
}

export interface SearchResult {
  explanation?: SearchExplanation;
  _id: string;
  title: string;
  markdown: string;
  tags: string[];
  score: number;
  highlights: SearchHighlight[];
  // Which retrievers surfaced the note when hybrid search answered. Absent or
  // empty for text-only Atlas Search and offline local results.
  matchedBy?: Array<"text" | "vector">;
}

export interface SemanticResult {
  _id: string;
  title: string;
  markdown: string;
  tags: string[];
  score: number;
}

export interface AutocompleteResult {
  _id: string;
  title: string;
}

export interface SyncStatus {
  online: boolean;
  syncing: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
  pendingPush: number;
  pendingEmbeddings: number;
  // Bumped when a background pull applies remote changes locally —
  // watched by useNotes to refetch.
  revision: number;
}

export interface LinkContext {
  before: string;
  text: string;
  after: string;
}

export interface NoteIndexStatus {
  state: "current" | "pending" | "failed" | "too_large";
  indexedVersion: string | null;
  attempts: number;
  retryAt: string | null;
  revision: number;
}

export interface BacklinkGroup {
  sourceId: string;
  title: string;
  updatedAt: string;
  count: number;
  stale: boolean;
  occurrences: Array<{
    ordinal: number;
    label: string;
    start: number;
    end: number;
    context: LinkContext | null;
  }>;
}

export interface NoteLinksResponse {
  noteId: string;
  updatedAt: string;
  index: NoteIndexStatus;
  backlinks: BacklinkGroup[];
  backlinkCount: number;
  backlinkOccurrenceCount: number;
  backlinkOffset: number;
  backlinkNextOffset: number | null;
}

export interface LinkIndexStatus {
  revision: number;
  pending: number;
  failed: number;
  tooLarge: number;
}

export interface CreateLinkRequest {
  operationId: string;
  expectedUpdatedAt: string;
  start: number;
  end: number;
  expected: string;
  title: string;
  label?: string;
  /** Look up an earlier attempt only; 404 NOT_COMMITTED if there was none. */
  replayOnly?: boolean;
}

export interface CreateLinkResponse {
  status: "created" | "replayed";
  source: Note | null;
  destination: Note | null;
  sourceId: string;
  destinationId: string;
  sourceUpdatedAt: string;
  replacement: string;
}

// Notes CRUD
export const api = {
  notes: {
    list: (notebookId?: string) =>
      request<Note[]>(
        `/notes${notebookId ? `?notebookId=${encodeURIComponent(notebookId)}` : ""}`,
      ),
    get: (id: string) => request<Note>(`/notes/${id}`),
    create: (data: Partial<Note>) =>
      request<Note>("/notes", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Note>, expectedUpdatedAt?: string) =>
      request<Note>(`/notes/${id}`, {
        method: "PUT",
        body: JSON.stringify({ ...data, expectedUpdatedAt }),
      }),
    delete: (id: string) =>
      request<{ success: boolean }>(`/notes/${id}`, { method: "DELETE" }),
    trash: () => request<Note[]>("/notes/trash"),
    emptyTrash: () =>
      // `ids` lists exactly the notes this request marked for purge.
      request<{ success: boolean; purged: number; ids: string[] }>("/notes/trash", {
        method: "DELETE",
      }),
    restore: (id: string) =>
      request<Note>(`/notes/${id}/restore`, { method: "POST" }),
    permanentDelete: (id: string) =>
      request<{ success: boolean }>(`/notes/${id}/permanent`, {
        method: "DELETE",
      }),
    revisions: (id: string) =>
      request<NoteRevisionSummary[]>(
        `/notes/${encodeURIComponent(id)}/revisions`,
      ),
    revision: (id: string, revisionId: string) =>
      request<NoteRevision>(
        `/notes/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}`,
      ),
    restoreRevision: (
      id: string,
      revisionId: string,
      mode: "copy" | "replace",
      expectedUpdatedAt?: string,
    ) =>
      request<Note>(
        `/notes/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/restore`,
        {
          method: "POST",
          body: JSON.stringify({
            mode,
            ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
          }),
        },
      ),
  },

  search: {
    query: async (q: string, filters: SearchFilters, signal?: AbortSignal) => {
      const res = await response(`/search?${searchParams(q, filters)}`, {
        signal,
      });
      return {
        results: (await res.json()) as SearchResult[],
        fallbackMessage: fallbackMessages.get(
          res.headers.get("X-Inkleaf-Search-Fallback") ?? "",
        ),
      };
    },
    autocomplete: async (
      q: string,
      filters: SearchFilters,
      signal?: AbortSignal,
    ) =>
      request<AutocompleteResult[]>(
        `/search/autocomplete?${searchParams(q, filters)}`,
        { signal },
      ),
  },

  semantic: {
    // Query search is unified under /search (hybrid). What's left is
    // note-to-note similarity, which isn't query-driven.
    related: (noteId: string) =>
      request<SemanticResult[]>(`/semantic/related/${noteId}`),
  },

  links: {
    // Backlinks and index state from the saved notes in SQLite. Works
    // offline: the index never needs Atlas.
    forNote: (
      id: string,
      page: { backlinkLimit: number; backlinkOffset: number },
      signal?: AbortSignal,
    ) =>
      request<NoteLinksResponse>(
        `/notes/${encodeURIComponent(id)}/links?backlinkLimit=${page.backlinkLimit}&backlinkOffset=${page.backlinkOffset}`,
        { signal },
      ),
    status: (signal?: AbortSignal) =>
      request<LinkIndexStatus>("/links/status", { signal }),
    create: (sourceId: string, body: CreateLinkRequest) =>
      request<CreateLinkResponse>(
        `/notes/${encodeURIComponent(sourceId)}/links/create`,
        { method: "POST", body: JSON.stringify(body) },
      ),
  },

  // Library archives. The server snapshots saved notes; the webview builds
  // the ZIP and owns the destination.
  library: {
    preflight: (includeTrash: boolean, signal?: AbortSignal) =>
      request<LibraryExportPreflight>(
        `/library/preflight?includeTrash=${includeTrash}`,
        { signal },
      ),
    createExport: (includeTrash: boolean, signal?: AbortSignal) =>
      request<LibraryExportJob>("/library/exports", {
        method: "POST",
        body: JSON.stringify({ includeTrash }),
        signal,
      }),
    exportPage: (id: string, cursor: string, signal?: AbortSignal) =>
      request<LibraryExportPage>(
        `/library/exports/${encodeURIComponent(id)}?cursor=${encodeURIComponent(cursor)}`,
        { signal },
      ),
    cancelExport: async (id: string) => {
      await response(`/library/exports/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    },
    /**
     * Release a job while the page unloads. `keepalive` lets the request
     * outlive the page. It can't be awaited, and failures are ignored: the
     * idle timeout and eviction cover a request that never arrives.
     */
    releaseExportOnExit: (id: string) => {
      fetch(`${API_BASE}/library/exports/${encodeURIComponent(id)}`, {
        method: "DELETE",
        keepalive: true,
      }).catch(() => {});
    },
  },

  sync: {
    status: () => request<SyncStatus>("/sync"),
    now: () => request<SyncStatus>("/sync/now", { method: "POST" }),
  },
};
