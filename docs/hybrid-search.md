# Walkthrough: Hybrid Search

Traces the full data flow when a user searches in Inkleaf, from the keyboard shortcut through the query embedding to MongoDB's `$rankFusion` stage and back to the UI.

There used to be two searches here: `Cmd+K` for keyword, `Cmd+Shift+K` for semantic. Making the user pick a mode before they've typed anything was always the weak part of the demo, and hybrid search removes the choice. One box, both retrievers, merged by rank.

```text
 Tauri Webview (localhost:5173)              Express Backend (localhost:3001)
 ================================            ================================
 Cmd+K
   |
   v
 setCommandPaletteOpen(true)                GET /api/search?q=...
   |  (App.tsx → Zustand)                      |  (routes/search.ts)
   v                                            v
 CommandPalette.tsx                           searchWithContext(q, tags, dates)
   |  200ms debounce on query                   |  picks a strategy, degrades
   v                                            v
 useSearch(query, filters)                   hybridSearch(q, tags, dates)
   |  (hooks/useSearch.ts)                      |  (services/hybrid-search.service.ts)
   v                                            v
 api.search.query(query, filters)            generateEmbedding(q, "query")
   |  (api/client.ts)                           |  Voyage voyage-4-lite (or OpenAI)
   |  GET request ───────────────────>          v
   |                                         $rankFusion
   |                                            |  text:   $search   (notes_search_index)
   |                                            |  vector: $vectorSearch (notes_vector_index)
   |                                            |  weights 0.4 / 0.6, rankConstant 60
   |                                            v
   |                                         + parallel $search for highlights
   v                                            |  joined back by _id
 SearchResult[]                                 v
   |                                         Response: SearchResult[]
   v                                            score, highlights, matchedBy, explanation
 SearchResults.tsx
   highlights + badges + Why?
```

---

## Step 1: Keyboard Shortcut, `Cmd+K`

Global keyboard shortcuts are registered in `App.tsx` via a `useEffect`:

**`frontend/src/App.tsx`**

```ts
const handleKeyDown = (e: KeyboardEvent) => {
  const isMod = e.metaKey || e.ctrlKey;

  // Cmd+K: Open command palette. One search now — /api/search fuses
  // full-text and vector results, so there's no separate semantic mode.
  if (isMod && e.key.toLowerCase() === "k") {
    e.preventDefault();
    setCommandPaletteOpen(true);
    return;
  }
```

`e.key.toLowerCase()` is still used because on macOS `e.key` stays lowercase even with Shift held when Cmd is pressed. That gotcha outlived the shortcut that needed it.

With the mode gone, so is `commandPaletteMode` in the Zustand store, and with it `openCommandPalette()`. Opening the palette is a single boolean now, which is the kind of deletion that makes a refactor feel worth it.

---

## Step 2: Command Palette

No tabs. One input. Its placeholder offers both halves of the search only while Atlas is online:

**`frontend/src/components/search/CommandPalette.tsx`**

```tsx
<Command.Input
  autoFocus
  value={query}
  onValueChange={setQuery}
  placeholder={
    status?.online
      ? "Search notes, or describe what you’re looking for…"
      : "Search notes"
  }
  ...
/>
```

The palette passes the query and filters to [useSearch](../frontend/src/hooks/useSearch.ts). **Filters** also lets you save a name, query and filters in local storage under `inkleaf-saved-searches`. Selecting a saved search restores all three search fields (tags and two dates) along with the query. A storage failure leaves the current search usable.

Arrow keys move between ranked results and Enter opens the selected note.

---

## Step 3: useSearch Hook

The hook waits 200 ms after the latest change, then starts search and title autocomplete together. A single AbortController covers both requests. Editing the query, changing filters or closing the palette cancels the previous timer and requests. Late responses cannot overwrite newer results or clear their loading indicator. Any embedding call already started on the server may still incur a charge.

The palette shows a spinner during the search and distinguishes a failed request from an empty result. Autocomplete can fail independently. Both requests use the same filters.

- `tags` accepts comma-separated paths. Any path can match, including its descendants. A dot is literal and `garden` matches `garden/spring` but excludes `gardener`.
- `modifiedFrom` includes its instant and `modifiedBefore` excludes it. The UI converts local calendar dates to midnight at the start of the first day and midnight after the last day. This handles daylight saving changes.
- The API accepts UTC timestamps ending in `Z` with seconds and up to three fractional digits. Invalid dates and empty or reversed time ranges return HTTP 400.

---

## Step 4: Choosing a search engine

[searchWithContext](../backend/src/services/search.service.ts) selects the engine. The route returns a `SearchResult[]` and, on fallback, an `X-Inkleaf-Search-Fallback` header. This lets the palette explain the search even when the response body is `[]`. The client maps known codes to messages and ignores unknown values. Driver exceptions and provider responses stay out of the diagnostics.

| Condition | Engine | Header value |
| --- | --- | --- |
| Hybrid search succeeds | MongoDB `$rankFusion` | Absent |
| No embedding provider configured | Atlas text search | `no-provider` |
| Embedding or fusion unavailable | Atlas text search | `hybrid-unavailable` |
| Offline | SQLite FTS5 | `offline` |
| Atlas text search fails | SQLite FTS5 | `atlas-unavailable` |

An empty successful hybrid search is final. A missing vector index can also yield only keyword matches without causing an error.

---

## Step 5: Query Embedding

Same as before, with one detail that matters: the query is embedded as a **query**, not a document.

```ts
const embedding = await generateEmbedding(query, "query");
if (!embedding) return null;
```

Voyage uses `input_type` to tune the vector asymmetrically, so a query embedding and a document embedding of the same words come out differently, on purpose. OpenAI ignores the parameter.

Returning `null` rather than `[]` is deliberate. It's the signal that says "no embedding, fall down a rung," which is different from "searched and found nothing."

---

## Step 6: `$rankFusion`

**`backend/src/services/hybrid-search.service.ts`**

```ts
{
  $rankFusion: {
    input: {
      pipelines: {
        text: [
          buildSearchStage(query, false),
          { $match: activeNoteFilter(tags, dates) },
          { $limit: CANDIDATES },
        ],
        vector: [
          {
            $vectorSearch: {
              index: "notes_vector_index",
              path: "embedding",
              queryVector: embedding,
              filter,
              numCandidates: CANDIDATES * 5,
              limit: CANDIDATES,
            },
          },
          { $match: activeNoteFilter(tags, dates) },
        ],
      },
    },
    combination: {
      weights: { text: 0.4, vector: 0.6 },
    },
    scoreDetails: true,
  },
}
```

Reciprocal rank fusion scores each document by where it *placed* in each retriever, not by what score it got:

```text
final_score = Σ  weight / (rank + 60)
```

That sidesteps the whole problem of comparing a BM25-ish `searchScore` (unbounded, roughly 1-10 here) against a cosine `vectorSearchScore` (0 to 1). You never have to normalize them, because ranks are already on the same scale.

The `60` is `rankConstant`, and it's fixed. It flattens the difference between the top few positions so a document that placed 1st in one retriever and nowhere in the other doesn't automatically beat a document that placed 3rd in both.

A few things the constants are doing:

| Setting                     | Why                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `CANDIDATES = 40`           | Wider than the final 20 on purpose. With no overlap between the two lists, RRF just interleaves them   |
| `numCandidates: 200`        | ANN search space for the vector half, 5× its own limit                                                 |
| `weights: 0.4 / 0.6`        | Vector leads slightly, because the text retriever already dominates on exact keyword matches. Tunable via `HYBRID_TEXT_WEIGHT` / `HYBRID_VECTOR_WEIGHT` |
| `$match: activeNoteFilter(tags, dates)` | Apply trash, tag and date filters in **both** sub-pipelines                            |
| `scoreDetails: true`        | Per-pipeline ranks for badges and explanations                                                         |

Inkleaf applies the date, tag and trash criteria **before** choosing up to 40 vector matches. This keeps closer notes outside the requested range from using up the candidate list. The text pipeline also filters before its limit. Both pipelines recheck the stored note with `$match` so an outdated index entry cannot bring back a trashed note.

[MongoDB vector prefilters](https://www.mongodb.com/docs/vector-search/query/aggregation-stages/vector-search-stage/#mongodb-vector-search-filtering) support exact membership tests. To include descendants, [vectorNoteFilter](../backend/src/services/search-filter.ts) looks up distinct tags on matching Atlas notes and keeps only paths matching the requested tags. A note tagged both `garden/spring` and `other` must never expand a search for `garden` to include all notes tagged `other`. This lookup runs only for searches with a tag filter.

For an existing library, [upgrade the vector index](../README.md#step-3-create-the-indexes) before using this version. The index needs `updatedAt`, `deletedAt` and `tags` as filter fields even if the embedding dimensions are unchanged.

Use **MongoDB 8.0 or later** with both indexes for hybrid search. Inkleaf returns the top 20 fused results without exposing pagination. MongoDB permits `$limit` and `$skip` within input pipelines, as described in the [`$rankFusion` reference](https://www.mongodb.com/docs/manual/reference/operator/aggregation/rankfusion/).

---

## Step 7: Getting Highlights Back

Here's the part that isn't in the docs' happy path.

Fusion inputs must preserve the selected documents, which rules out `$project`. By the time the fusion stage emits documents, `$meta: "searchHighlights"` is gone. So the obvious approach, asking `$search` for highlights inside the sub-pipeline and projecting them after, doesn't work.

The workaround is to run the text retriever a second time, on its own, purely to harvest highlights, and join them onto the fused ranking by `_id`:

```ts
const highlightPipeline = [
  buildSearchStage(query, true),  // withHighlight
  { $match: activeNoteFilter(tags, dates) },
  { $project: { highlights: { $meta: "searchHighlights" } } },
  { $limit: CANDIDATES },
];

const [fused, highlighted] = await Promise.all([
  notes.aggregate<FusedDoc>(fusionPipeline).toArray(),
  notes.aggregate(highlightPipeline).toArray(),
]);
```

Both aggregations run in parallel, and the `$search` stage itself is built by one shared function, so the two runs can't drift apart. Yes, this means the text retriever executes twice. That's the cost of keeping highlights, and highlights are most of what makes a search result readable.

That leaves documents only the *vector* retriever found. They have no keyword hit to highlight, by definition. `services/snippet.ts` fills the gap with Atlas-shaped output so the UI can't tell the difference:

```ts
return linkSafeSnippet(doc.markdown, query);
```

`linkSafeSnippet()` calls `buildHighlight()`, which marks any query terms that do appear in the body (a semantic hit often shares *some* words), windowed around the first match. `buildExcerpt()` is the last resort: a plain leading excerpt, no marks. Both emit the same `{ value, type: "hit" | "text" }` segments that Atlas Search returns and that the local FTS5 path already mimics. For a note that may contain note links, both work on the body with links projected to their labels (`projectNoteLinks`), so a window never starts or ends inside `[Label](inkleaf:note/<id>)`.

### Note links in search

A note link is stored as `[Label](inkleaf:note/<24-hex id>)`. Search treats the label as the text:

- **Offline (SQLite FTS5)** indexes `notes.search_markdown`, the body with links projected to labels, through the `notes_fts_source` view. The link indexer fills it after each change, with `search_source` recording the body it was built from. A markdown change makes it stale in the same write (the view and triggers use it only while `search_source` equals `markdown`), so a search for `note`, `inkleaf` or a generated ID never matches a link destination. Until the indexer catches up (normally well under a second), and for a note too large to parse, FTS falls back to the raw body with `inkleaf:` destinations stripped textually (too-large notes) or as written (the short window).
- **Embeddings** use the same projection, so IDs never reach a provider.
- **Atlas Search** indexes the raw `markdown` field. 1.9.0 does not change Atlas indexes, so a query for a generated hex ID can still match the notes that link to it in Atlas text and hybrid search. `inkleaf:note/<id>` is a single token under the standard analyzer, so `note` and `inkleaf` alone do not match. Displayed snippets never show the destination: `linkSafeHighlights()` keeps an Atlas or FTS highlight only when its text appears verbatim in the projected body and rebuilds it from that body otherwise.

---

## Step 8: Explaining a result

[explainRanking](../backend/src/services/ranking.ts) reads positive integer ranks from the existing `scoreDetails`. Each matching retriever gets one badge and at most one contribution. For example, a first-place keyword match at weight 0.4 contributes `0.4 / 61`. A hybrid result found only by that retriever can carry this explanation.

```json
{
  "engine": "hybrid",
  "contributions": [
    { "pipeline": "text", "rank": 1, "weight": 0.4, "contribution": 0.006557377049180328 }
  ]
}
```

The backend uses the same weights as the fusion query. It sends the breakdown only if the contributions sum to MongoDB’s score within an absolute tolerance of `1e-9`, before display rounding. Missing ranks, invalid weights or a score mismatch leave the breakdown unavailable. No additional query or embedding call is needed.

---

## Step 9: Results Rendered in the UI

```ts
interface SearchResult {
  _id: string;
  title: string;
  markdown: string;
  tags: string[];
  score: number;                        // fused RRF score, ~0.01-0.03
  highlights: SearchHighlight[];
  matchedBy?: Array<"text" | "vector">; // absent on text-only and offline results
  explanation?: {
    engine: "hybrid" | "atlas" | "local";
    contributions?: Array<{
      pipeline: "text" | "vector";
      rank: number;
      weight: number;
      contribution: number;
    }>;
  };
}
```

Select **Why?** with the mouse or use Tab and Enter or Space to expand it without opening the note. Hybrid results show verified contributions and the combined score to six decimal places when available. Atlas text and SQLite results explain their respective keyword ranking methods.

The renderer prefers a passage with a marked term when Atlas returns multiple highlights.

**`frontend/src/components/search/SearchResults.tsx`**

```ts
const best =
  highlights.find((h) => h.texts.some((t) => t.type === "hit")) ??
  highlights[0];
```

Clicking a result sets `activeNoteId` in the Zustand store and closes the palette.

---

## Search demo

Run `pnpm test:atlas` with Docker running. The [integration fixture](../backend/tests/live/search.test.ts) creates disposable notes in Atlas Local and supplies a synthetic query vector of `[1, 0, 0]`. These examples use the fixture data and require no hosted database or paid embeddings.

Search for `amber` with `tags=parent.a`. **Keyword** contains a highlighted hit and **Vector** appears through semantic retrieval alone. The trashed note and a tag spelled `parentXa/child` are excluded.

For a reproducible comparison of all three match types, the test runs the equivalent of this request.

```http
GET /api/search?q=grafting&tags=garden.a&modifiedFrom=2025-04-01T00:00:00.000Z&modifiedBefore=2025-04-02T00:00:00.000Z
```

| Note | Expected result | Reason |
| --- | --- | --- |
| Orchard glossary | Keyword only | Contains “grafting” and has no embedding |
| Orchard journal | Semantic only | Matches the vector and contains no matching term |
| Orchard tools | Both | Contains “grafting” and has a matching vector |
| Orchard excluded | Absent | Modified exactly at the exclusive upper bound |

The fixture also inserts 45 closer vectors in each of three groups that fail the date, trash or tag constraint. A date-only search for `grafting` on March 31, 2025 UTC must find **Earlier journal** by vector alone, even though an unfiltered lookup of the 40 nearest vectors misses it. The test creates the index, runs setup again and verifies all three filter fields survive a later dimension change. The [offline tests](../backend/tests/search-indexes.test.ts) check the in-place upgrade command for older indexes. The pinned Atlas Local image rejects in-place vector index updates.

The fixture checks the sum for each hybrid hit. With the provider disabled or returning HTTP 503, only the glossary and tools appear. Title autocomplete for `Orch` with the same filters returns the three in-range notes.

## Local search benchmark

From a checkout with the `v1.6.3` tag, installed dependencies, Git and tar, run the following command.

```bash
pnpm --filter backend exec tsx scripts/benchmark-search.ts
```

The [benchmark](../backend/scripts/benchmark-search.ts) extracts the tagged backend source into a temporary directory. Both versions use the current dependencies and separate in-memory SQLite databases with 200 synthetic notes of about 1 KB each. Each query returns 20 results. The script alternates request order, warms up each case 30 times and times 200 requests per case over loopback HTTP through reading the response body.

One run on Apple silicon with Node.js 26.15.1 produced these measurements.

| Query | Version | JSON bytes | Median (ms) | p95 (ms) |
| --- | --- | ---: | ---: | ---: |
| `grafting` | 1.6.3 | 26,656 | 0.381 | 0.491 |
| `grafting` | 1.8.0 development | 27,316 | 0.390 | 0.487 |
| `grafting` with `tags=garden` | 1.6.3 | 26,696 | 0.317 | 0.352 |
| `grafting` with `tags=garden` | 1.8.0 development | 27,356 | 0.356 | 0.401 |

The local explanation added 33 bytes per hit, or 660 bytes per uncompressed response. Timing varies by machine and run. These figures cover SQLite keyword search only and exclude startup, JSON parsing, UI debounce and rendering. Atlas network latency, hybrid payloads and embedding calls are outside this measurement.

## Summary

| Layer          | File                                        | What happens                                                        |
| -------------- | ------------------------------------------- | ------------------------------------------------------------------- |
| Shortcut       | `App.tsx`                                   | `Cmd+K` → `setCommandPaletteOpen(true)`                             |
| Palette        | `components/search/CommandPalette.tsx`      | Passes the query to `useSearch` and handles selection        |
| Hook           | `hooks/useSearch.ts`                        | Debounces and cancels search and autocomplete together                           |
| API Client     | `api/client.ts`                             | `GET /api/search?q=...`                                             |
| Route          | `routes/search.ts`                          | Validates query and filters, sets the fallback header                             |
| Strategy       | `services/search.service.ts`                | hybrid → text-only → local FTS5, same shape from each               |
| Embedding      | `services/embeddings.ts`                    | Voyage `voyage-4-lite` (1024-dim) with `input_type: "query"`         |
| Fusion         | `services/hybrid-search.service.ts`         | `$rankFusion` over `$search` + `$vectorSearch`, weights 0.4 / 0.6   |
| Highlights     | `services/hybrid-search.service.ts`         | Parallel `$search` run, joined by `_id`                             |
| Snippets       | `services/snippet.ts`                       | Synthesized highlights for vector-only hits                         |
| Results        | `components/search/SearchResults.tsx`       | Highlights, badges and expandable ranking details                    |

## Related

- [Saving a note](save-note.md), which is how the embeddings these searches depend on get generated
- [Hybrid search with `$rankFusion`](https://www.mongodb.com/docs/vector-search/hybrid-search/hybrid-search-overview/)
