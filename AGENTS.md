# Inkleaf

Inkleaf is a single-user Markdown notebook built with React, Tauri v2, Express and SQLite. It demonstrates MongoDB Atlas Search, Vector Search and hybrid retrieval with `$rankFusion`.

## Running and verifying changes

Use Node.js 22.13 or newer (CI uses 24) and the pnpm version pinned in the root `package.json`. Run commands from the repository root unless indicated.

```bash
pnpm install --frozen-lockfile
pnpm --filter frontend exec playwright install chromium --only-shell  # once per browser version
pnpm dev          # Express and Vite in browser development
pnpm dev:tauri    # Express and the Tauri development app, including Vite
pnpm build        # compile backend, check scripts and tests, build frontend
pnpm test         # version, backend, multi-store sync and Chromium tests
pnpm test:desktop # real Tauri recovery test on macOS
(cd frontend/src-tauri && cargo check --locked)
```

Push and PR checks run both suites without hosted Atlas or provider keys. A separate Linux job runs the integration suite against a disposable Atlas Local service on loopback. Keep hosted credentials out of CI. The desktop runner compiles a separate locked Rust build, launches it twice and uses temporary files. The browser suite uses isolated Express and in-memory SQLite.

**Keep integration tests isolated.** `pnpm test:atlas` starts a new Atlas Local container via `backend/scripts/test-atlas.sh`. CI uses this same command. Accept only Docker's assigned loopback port, never a MongoDB URI from the environment or a hosted cluster. Keep the test subprocesses independent of the root `.env`. Preserve the random database names and cleanup of owned resources. On macOS, `pnpm test:release` runs this check first, then the offline and native suites. See [test setup](CONTRIBUTING.md#atlas-integration-tests) and [release checks](docs/release-plan.md).

Consult the [inkleaf-reference skill](.claude/skills/inkleaf-reference/SKILL.md) when configuring the environment, changing embeddings or sync, or touching shortcuts.

**Shared packages.** `packages/note-links` (`@inkleaf/note-links`) holds the note-link parser, serializer and cross-runtime fixtures. Use it for every link parse or rewrite instead of ad hoc regexes. Only a literal, valid `inkleaf:note/<24-hex>` destination binds. Rewrites that must keep links, like the editor's Format command, compare `sameLinkOccurrences` before applying output and leave the editor unchanged with an explanation otherwise. Backend and frontend consume its compiled, gitignored `dist/`. The root, backend and frontend scripts that need it, including `test:atlas` and the Atlas maintenance scripts, run `pnpm --filter @inkleaf/note-links build` first. Add the same step to any new script that imports it. Its `prepare` script only runs when `pnpm install` actually installs or relinks packages, not when `node_modules` is already current. Direct runners such as `pnpm --filter backend exec tsx …`, `node --test …` or an IDE test runner use whatever `dist/` exists, so run that build command after switching branches or editing the package. `pnpm test` runs its Node suite, and `frontend/tests/note-links.test.mjs` compares Node and Chromium results.

## Runtime and storage

- The root dev scripts use `concurrently`. Vite serves the UI at `http://localhost:5173` in development. The packaged webview loads `frontend/dist`. Both need a **separate Express process**. Keep the unauthenticated API bound to loopback (`127.0.0.1:3001` by default).
- Initialize SQLite (`node:sqlite`, default `backend/data/inkleaf.db`) and start listening before Atlas connects. Preserve the 5-second MongoDB server selection timeout. Let sync retry connection failures. Local saves and keyword search work without Atlas but require Express.
- In `backend/src/db/sqlite.ts`, migrate existing stores with additive, guarded changes. Inspect `PRAGMA table_info` before `ALTER TABLE ... ADD COLUMN`. Creating a table if absent leaves existing schemas unchanged.

## Editing and recovery

- Keep acknowledged SQLite notes separate from drafts in Zustand. Update dependent fields in one `set()` call, as in `acknowledgeSave`. Capture title, Markdown and tags together on each edit. Persist a recovery copy per note in `localStorage` via `frontend/src/lib/drafts.ts`. If storage fills up, warn and continue saving to SQLite.
- In `frontend/src/lib/saveNote.ts`, debounce writes for 400 ms and serialize them per note ID. Read the latest draft after the previous write settles. Send the base revision as `expectedUpdatedAt`. Compare it inside the SQL update and advance `updatedAt` monotonically. An acknowledgement must preserve newer edits made during the request.
- **Saved locally** means SQLite acknowledged the write. Show Atlas status separately. Offer **Retry** for recovered or retryable drafts. A confirmed **Discard** clears only the selected draft. Keep it available for conflicts and oversized requests. Preserve stale (409) and missing-note (404) drafts for **Save as copy**. Never replay a recovered draft over newer content automatically.
- Use the active draft for preview and export. Flush pending edits before trashing and stop if a draft remains. Keep CodeMirror mounted across saves to preserve cursor, history and search state. See [the save walkthrough](docs/save-note.md).
- **View modes** are `edit`, `preview` and `split`. Keep one `MarkdownEditor` mounted in the first pane for every mode. Preview hides it with `visibility` and `inert` and blurs it. Split needs 300 px per pane plus a divider (`SPLIT_MIN_WIDTH`) and has priority over the right panel: measure the workspace after the left sidebar, move Related notes (later Links) to a modal drawer first (background inert, focus trapped and restored, closed by Escape, modifier shortcuts, note changes and widening), and show the editor alone only when Split still cannot fit. Never change the preference for width. The preview renders the deferred draft in memoized top-level chunks from `lib/markdownBlocks.js`. Keep that splitter conservative and extend `tests/markdown-blocks.test.mjs` with any new rule.
- **Favorites and the preferred view mode** live in the versioned `inkleaf-preferences` key via `lib/preferences.ts`. They are device-local and never call the backend or mark notes dirty. Each change merges into the latest stored record, and a record from a newer version is never overwritten. Trash keeps a favorite's ID. Forget an ID only after a confirmed local purge: a successful `DELETE /api/notes/:id/permanent` (404 unless that trashed note was marked) or exactly the `ids` returned by `DELETE /api/notes/trash`. Never infer a purge from a missing list entry. Remote purges may leave hidden IDs in storage, and a purge that sync later cancels returns unstarred.
- **Revision history** stores saved snapshots separately from drafts. Keep ordinary five-minute edit intervals local to each device. Capture displaced versions in the SQLite write transaction. Restore copies with a fresh ID and guard confirmed replacements with `expectedUpdatedAt`. See [revision history](docs/save-note.md#revision-history).

## Trash and sync

- `DELETE /api/notes/:id` moves a note to Trash (`deleted=1`, `deleted_at` in SQLite and `deletedAt` in Atlas). Keep the content recoverable. The sidebar shows `GET /api/notes/trash`. Undo and `POST /api/notes/:id/restore` clear the deletion markers. `DELETE /api/notes/:id/permanent` and `DELETE /api/notes/trash` queue permanent removal.
- `backend/src/services/sync.service.ts` pushes dirty rows, pulls changes, then processes embeddings. `useSyncStatus` polls `GET /api/sync` for the header and remote revision changes. `POST /api/sync/now` requests an immediate cycle.
- Before reconciliation, compare the credential-redacted URI and database name with `sync_state.remote_identity`. A missing or changed identity marks existing rows dirty for a full push. This prevents an empty new remote from erasing the local library.
- Resolve competing edits by `updatedAt`. A newer remote version wins even over a stale deletion. Guard remote writes with the observed version and local acknowledgements with the pushed version. Use `updateOne` with `$set` to preserve Atlas-only embeddings. Include all recoverable fields even when a note's first push is to Trash. Only `purge_pending` rows may trigger `deleteOne`.
- Pull remote IDs and timestamps, then fetch missing or newer bodies. A global time cutoff misses late offline edits. Reconcile absent remote IDs as permanent deletions of **clean** local rows, including trash. Guard SQL writes against concurrent edits. Preserve local content when repairing legacy deletion markers.
- Process `embedding_pending` only for clean, active notes. Check remote and local versions and deletion state before calling the provider. Recheck before writing the vector and clearing pending work. Keep failed work queued.
- Use `note_revisions` for immutable snapshots. Keep them out of FTS, Atlas Search and embeddings. Use MongoDB transactions for a parent plus at most two newest snapshots, bounded history-only batches, and purges. History errors must not prevent guarded note sync. Keep failed batches and incomplete purge cleanup queued. Notify editors after a timestamp-only collision bump and honor the old edit base only until a real write intervenes. Refresh missing history when `historyVersion` changes, including history-only writes. Keep the same newest 50 versions per note on each store.

## Link index

- `note_links`, `note_link_malformed` and `link_index_state` are derived from `notes.markdown` and rebuildable. SQLite triggers in `sqlite.ts` enqueue a source in the writer's transaction on insert or an actual markdown change. Flag-only writes never enqueue. A write that changes `updated_at` but not `markdown` advances `indexed_version` only when the source is not pending and its indexed version matched the previous timestamp. Never bump note timestamps, capture revisions or request embeddings for index maintenance. Keep Atlas unaware of the index.
- `links.service.ts` drains the queue outside the save path and parses in a worker thread, because micromark is superlinear on giant paragraphs. Commit a parse only if the `generation` is unchanged and the body still matches. Failed sources keep their previous rows and wait with backoff. A parse timeout or a single block over `MAX_PARAGRAPH_UNITS` marks the source `too_large` (`too_large_generation = generation`). It keeps its previous rows and is skipped until a markdown change bumps the generation or a rebuild runs. `too_large_versions` records the parser and format versions that gave up, and startup recovery retries the source under any other version. Per-parse timeouts start after the worker reports that the parser has loaded. A worker that fails to load is retried with backoff. Parse inline only when a thread cannot be created. Store context excerpts with each occurrence so reads never load source bodies, and page backlinks. Excerpts render every link in the window as its label and drop links cut by the window edge, so raw `inkleaf:note/<id>` never reaches a snippet. Store `malformed` ranges from `scanNoteLinks` in `note_link_malformed`, with the label the package reads from the parsed node. Never derive a label from raw link text, where a destination or title can contain `](`. They never count as outgoing links or backlinks and appear only in `GET /api/links/unresolved` with reason `malformed`. Prefilter bodies with `mayContainNoteLinkSyntax`, which also admits malformed destinations. Startup recovery enqueues rows that lack state, use another parser version or whose `indexed_version` differs from `notes.updated_at`. A target rename, trash or restore only needs the read-time join. Hide trashed and purge-pending sources. Bump `NOTE_LINK_PARSER_VERSION` when parse results change and `LINK_INDEX_FORMAT_VERSION` in `links.service.ts` when stored fields such as excerpts change. Startup re-enqueues rows indexed with either older version. SQLite waits at most 1 s (`busy_timeout`) for another connection's write lock. On `SQLITE_BUSY` the indexer pauses for 5 s, doubling to 60 s, without counting a parse failure.

## Search

- `GET /api/search` returns one ranked `SearchResult` shape. `search.service.ts` falls back from hybrid retrieval to Atlas text search to SQLite FTS5. Keep engine selection server-side. `GET /api/search/autocomplete` suggests titles. `GET /api/semantic/related/:noteId` provides online-only note similarity and returns 503 with code `OFFLINE` when disconnected.
- Exclude trash everywhere. Apply `activeNoteFilter(tags, dates)` to text, vector, highlight and autocomplete pipelines. Use `vectorNoteFilter` in `$vectorSearch.filter` before the candidate limit. Resolve descendants to literal tag values for vector search and retain the following `$match` to guard against stale indexed data. Match SQLite’s inclusive start and exclusive end instants. Filter FTS by `deleted=0` and quote each escaped token before `MATCH` to handle punctuation.
- Hybrid retrieval requires MongoDB 8.0+. Keep 40 candidates per retriever for overlap and 20 final results. Inkleaf has no pagination. Fusion inputs select and order documents, including a text `$limit`. Keep `$project` outside the fusion inputs.
- Read the fused score from `$meta: "score"`. Reciprocal rank fusion sums `weight / (rank + 60)`. Map positive ranks in `scoreDetails` to `matchedBy` badges. Only expose contributions that sum to the fused score within tolerance. A missing vector index can produce text-only hits without throwing. Use fixed `X-Inkleaf-Search-Fallback` codes even for empty results. Keep raw errors and driver details out of responses.
- Fusion loses `searchHighlights`. Run a second highlighted `$search` in parallel and join on `_id`. For vector-only hits, use `buildHighlight` or `buildExcerpt` in `snippet.ts`. Escape user input in regexes. See [hybrid search](docs/hybrid-search.md).
- `useSearch(query, filters)` returns results, suggestions, fallback messages and request state. Debounce for 200 ms, abort both requests on query or filter changes or close, and ignore stale completions. Keep palette results as cmdk `Command.Item` entries for arrow keys and Enter. Stabilize any new callback exposed by the hook with `useCallback`.

## Atlas maintenance

Verify the target `MONGODB_URI` and `MONGODB_DB` (default `inkleaf`) before running maintenance scripts. Use a disposable database for tests.

- **Destructive** — `pnpm seed` replaces the target notes and their associated revisions with 17 sample notes. It refuses a populated collection unless `--force` or `SEED_FORCE=1` is set. It generates embeddings when the configured provider's key is present.
- `pnpm create-indexes` creates the collection if needed and ensures the text and vector indexes. Share definitions in `backend/src/db/search-indexes.ts`. Upgrade missing vector filter fields in place while preserving existing options and dimensions.
- `backend/src/services/embeddings.ts` uses Voyage by default (`voyage-4-lite`, 1024 dimensions) or the OpenAI SDK (`text-embedding-3-small`, 1536 dimensions). Voyage uses a bearer key at `https://ai.mongodb.com/v1/embeddings`. Pass `"query"` for search queries and `"document"` for note content. OpenAI ignores the input type.

### Switching providers

Stop the backend before changing the provider, model or dimensions. Verify the database and SQLite path, then run `pnpm reembed`. Different models can produce incompatible vectors even at the same dimensions.

1. Generate and validate all replacement vectors before dropping an incompatible index. `--keep-index` skips vector index changes and rejects a known dimension mismatch.
2. Write each vector only if the Atlas note version still matches. Create `notes_vector_index` if absent or dropped, then ensure `notes_search_index` exists because a vector index drop can also remove the text index.
3. Clear pending flags only for matching, clean, active SQLite rows after successful writes. If interrupted after a drop, keep the backend stopped, fix the failure and rerun. Provider charges may repeat. Confirm indexes are ready before testing search.

## Implementation conventions

- **TypeScript** — Use `.js` extensions on relative backend imports (NodeNext). Annotate Express routers (`const router: IRouter = Router()`) to avoid TS2742 with pnpm. Narrow Express v5 route parameters (`string | string[]`) for single IDs. React 19 uses `React.ReactElement` and an explicit initial value for `useRef`.
- **Styling** — Tailwind v4 uses `@tailwindcss/vite` and `@import "tailwindcss"` in `globals.css`. Register `--ink-*` tokens in `@theme` and define light and dark values under `:root` and `.dark`. Preserve the early theme script in `index.html`, the dark default and the `inkleaf-theme` storage key.
- **Keyboard** — On macOS, Cmd with Shift can still produce lowercase letters. Compare `e.key.toLowerCase()` and inspect `e.shiftKey`. Update the reference skill and shortcut help together.
- **Tauri** — In `frontend/src-tauri/tauri.conf.json`, keep `beforeDevCommand` set to `pnpm dev`, titles on individual windows and the API origin in CSP `connect-src`. Keep build icons in `src-tauri/icons/`. In `src-tauri/src/lib.rs`, add native items to a `SubmenuBuilder` and emit events in `on_menu_event`. Webview listeners use `@tauri-apps/api/event` for `show-keyboard-shortcuts`, `menu-import` and `menu-export`.
- **Markdown files** — Import and export stay in the frontend. `lib/markdownFile.ts` uses `js-yaml`. Resolve title from frontmatter, first H1, then filename stem. Import via `api.notes.create()` with fresh timestamps. Export title, tags, createdAt and updatedAt in frontmatter. `lib/fileIO.ts` uses a file input and Blob in browsers, and Tauri dialog and fs plugins on desktop. Desktop file access is scoped to `$HOME/**` in `capabilities/default.json`.

## Versioning

For a release, bump all six versions together.

- `package.json`
- `frontend/package.json`
- `backend/package.json`
- `frontend/src-tauri/tauri.conf.json` (reported desktop version)
- `frontend/src-tauri/Cargo.toml`
- `frontend/src-tauri/Cargo.lock` (regenerate with `cargo update -p inkleaf` in `frontend/src-tauri/`, never hand-edit)
