---
name: inkleaf-reference
description: Inkleaf lookup reference — the .env environment variables (MongoDB/embedding provider/sync/hybrid-weight settings and their defaults) and the app's keyboard shortcuts. Use when configuring .env, changing embedding or sync behavior, or adding/changing a keyboard shortcut.
---

# Inkleaf reference

## Environment variables

The backend reads `.env` at the repository root. The standalone desktop app reads `~/Library/Application Support/com.inkleaf.app/.env` instead and ignores `PORT` and `SQLITE_PATH` there. Vite reads the frontend environment separately. Set `VITE_API_URL` in the shell or in `frontend/.env` before starting or building the frontend. If you change `PORT`, set `VITE_API_URL` to match for browser development. For the desktop app, start it with `INKLEAF_BACKEND_PORT` set to that port, which also updates the Tauri CSP. Keep provider and database credentials out of Vite variables.

| Variable | Required | Description |
|----------|----------|-------------|
| `MONGODB_URI` | For Atlas and maintenance scripts | Atlas connection string. Local SQLite editing and keyword search work without it |
| `EMBEDDING_PROVIDER` | No (default `voyage`) | Embedding backend: `voyage` (MongoDB's Voyage AI) or `openai` |
| `VOYAGE_API_KEY` | For Vector Search (voyage provider) | Voyage AI key; used against `https://ai.mongodb.com/v1/embeddings` |
| `OPENAI_API_KEY` | For Vector Search (openai provider) | OpenAI API key with access to the configured embedding model |
| `EMBEDDING_MODEL` | No | Override the model. Defaults: `voyage-4-lite` (voyage), `text-embedding-3-small` (openai) |
| `EMBEDDING_DIMENSIONS` | No | Override vector dimensions. Defaults: 1024 (voyage), 1536 (openai). Must match the model and the Atlas vector index |
| `PORT` | No (default 3001) | Backend port. `0` lets the system choose a free one, which the backend prints at startup |
| `INKLEAF_BACKEND_PORT` | No | Read by the desktop app when it launches, not from `.env`. Port of a backend on this computer, used instead of `VITE_API_URL` |
| `VITE_API_URL` | No (default `http://localhost:3001`) | Frontend API origin without a trailing slash. The client appends `/api` |
| `SEED_FORCE` | No | Setting this to `1` lets `pnpm seed` delete all existing notes and their associated revisions in the target database. Leave it unset for normal use |
| `MONGODB_DB` | No (default `inkleaf`) | Database name |
| `SQLITE_PATH` | No (default `backend/data/inkleaf.db`) | Local offline store location |
| `SYNC_INTERVAL_MS` | No (default 15000) | Background sync tick interval |
| `HYBRID_TEXT_WEIGHT` | No (default 0.4) | `$rankFusion` weight for the full-text sub-pipeline |
| `HYBRID_VECTOR_WEIGHT` | No (default 0.6) | `$rankFusion` weight for the vector sub-pipeline |

Integration and release tests use a disposable Atlas Local container. The runner provides `INKLEAF_TEST_ATLAS_PORT` internally. Do not set a test URI or port in `.env`.

Stop the backend before changing `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL` or `EMBEDDING_DIMENSIONS`. Follow [Switching providers in AGENTS.md](../../../AGENTS.md#switching-providers) to verify the target and run `pnpm reembed`.

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Cmd+N | Create a new note (focuses the title input) |
| Cmd+K | Open the search palette |
| Cmd+/ | Show keyboard shortcuts |
| Cmd+E / Cmd+Shift+E | Switch to edit / preview |
| Cmd+Shift+F | Format Markdown |
| `[[` | Open the note picker in the editor. ↑ / ↓ and Enter choose, Escape keeps the typed text |
| Cmd+click (Ctrl+click elsewhere) | Follow or repair the note link under the pointer in the editor |
| ↑ / ↓ and Enter | Navigate and select search results |
| Cmd+Shift+T | Toggle light/dark theme |
| Cmd+\ | Toggle sidebar |
| ↑ / ↓ | Previous / next note when the note list is focused |
| Cmd+O | Import a Markdown file as a new note (desktop menu accelerator, so the app hides it in a browser) |
| Cmd+S | Export the active note as a Markdown file (desktop menu accelerator, so the app hides it in a browser) |
| Escape | Close command palette |

On macOS, Cmd with Shift can still produce lowercase letters. Use `e.key.toLowerCase()` and check `e.shiftKey` separately, as described in [AGENTS.md](../../../AGENTS.md#implementation-conventions).
