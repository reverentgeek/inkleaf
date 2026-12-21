import { activeNoteFilter, type ModifiedRange } from "./search-filter.js";
import { getDb } from "../db/connection.js";
import { isOnline } from "./sync.service.js";
import { localSearch, localAutocomplete } from "./local-search.service.js";
import { hybridSearch } from "./hybrid-search.service.js";
import { isEmbeddingConfigured } from "./embeddings.js";
import { linkSafeHighlights } from "./snippet.js";
import type { SearchResult, AutocompleteResult } from "../types/index.js";

type Fallback =
  "offline" | "no-provider" | "hybrid-unavailable" | "atlas-unavailable";

interface SearchResponse {
  results: SearchResult[];
  fallback?: Fallback;
}

// The reason belongs to the whole query, including queries with no hits.
// Never forward exception messages, provider responses or connection details.
export async function searchWithContext(
  query: string,
  tags?: string[],
  dates?: ModifiedRange,
): Promise<SearchResponse> {
  const response = await searchByEngine(query, tags, dates);
  // Every engine highlights stored Markdown. Never show raw note-link IDs.
  for (const result of response.results)
    result.highlights = linkSafeHighlights(
      result.markdown,
      query,
      result.highlights ?? [],
    );
  return response;
}

async function searchByEngine(
  query: string,
  tags?: string[],
  dates?: ModifiedRange,
): Promise<SearchResponse> {
  const local = (fallback: Fallback): SearchResponse => ({
    results: localSearch(query, tags, dates).map((hit) => ({
      ...hit,
      explanation: { engine: "local" },
    })),
    fallback,
  });
  if (!isOnline()) return local("offline");

  const configured = isEmbeddingConfigured();
  if (configured) {
    try {
      const results = await hybridSearch(query, tags, dates);
      if (results) return { results };
    } catch {
      console.warn(
        "Hybrid search unavailable. Retrying with Atlas text search.",
      );
    }
  }

  try {
    const hits = await atlasSearch(query, tags, dates);
    return {
      results: hits.map((hit) => ({
        ...hit,
        explanation: { engine: "atlas" },
      })),
      fallback: configured ? "hybrid-unavailable" : "no-provider",
    };
  } catch {
    console.warn("Atlas Search unavailable. Retrying with SQLite.");
    return local("atlas-unavailable");
  }
}

export async function searchNotes(
  query: string,
  tags?: string[],
  dates?: ModifiedRange,
): Promise<SearchResult[]> {
  return (await searchWithContext(query, tags, dates)).results;
}

async function atlasSearch(
  query: string,
  tags?: string[],
  dates?: ModifiedRange,
): Promise<SearchResult[]> {
  const db = getDb();

  const must: Record<string, unknown>[] = [
    {
      text: {
        query,
        path: ["title", "markdown"],
        fuzzy: { maxEdits: 1 },
      },
    },
  ];

  const pipeline = [
    {
      $search: {
        index: "notes_search_index",
        compound: { must },
        highlight: {
          path: ["title", "markdown"],
        },
      },
    },
    // Exclude trashed notes (soft-deleted docs remain in Atlas with deletedAt
    // set; `null` also matches docs that never had the field).
    { $match: activeNoteFilter(tags, dates) },
    {
      $project: {
        title: 1,
        markdown: 1,
        tags: 1,
        score: { $meta: "searchScore" },
        highlights: { $meta: "searchHighlights" },
      },
    },
    { $limit: 20 },
  ];

  return db.collection("notes").aggregate<SearchResult>(pipeline).toArray();
}

export async function autocompleteNotes(
  query: string,
  tags?: string[],
  dates?: ModifiedRange,
): Promise<AutocompleteResult[]> {
  if (!isOnline()) return localAutocomplete(query, tags, dates);
  try {
    return await atlasAutocomplete(query, tags, dates);
  } catch {
    console.warn("Atlas autocomplete unavailable. Retrying with SQLite.");
    return localAutocomplete(query, tags, dates);
  }
}

async function atlasAutocomplete(
  query: string,
  tags?: string[],
  dates?: ModifiedRange,
): Promise<AutocompleteResult[]> {
  const db = getDb();

  const pipeline = [
    {
      $search: {
        index: "notes_search_index",
        autocomplete: {
          query,
          path: "title",
        },
      },
    },
    { $match: activeNoteFilter(tags, dates) },
    {
      $project: {
        title: 1,
      },
    },
    { $limit: 8 },
  ];

  return db
    .collection("notes")
    .aggregate<AutocompleteResult>(pipeline)
    .toArray();
}
