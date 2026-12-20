---
name: inkleaf-reference
description: Inkleaf lookup reference — the .env environment variables (MongoDB/embedding provider/sync/hybrid-weight settings and their defaults) and the app's keyboard shortcuts. Use when configuring .env, changing embedding or sync behavior, or adding/changing a keyboard shortcut.
---

# Inkleaf reference

## Environment variables

The backend reads `.env` at the repository root. Vite reads the frontend environment separately. Set `VITE_API_URL` in the shell or in `frontend/.env` before starting or building the frontend. If you change `PORT`, update the frontend URL and Tauri CSP `connect-src` to match. Keep provider and database credentials out of Vite variables.

| Variable | Required | Description |
|----------|----------|-------------|
| `MONGODB_URI` | For Atlas and maintenance scripts | Atlas connection string. Local SQLite editing and keyword search work without it |
| `INKLEAF_TEST_MONGODB_URI` | For `pnpm test:atlas` | Supply in the shell or root `.env`. Shell values take precedence. GitHub Actions sets a loopback URI for its disposable Atlas Local instance. The local `pnpm test:release` command can also use the root `.env` cluster. Tests generate separate database names |
| `EMBEDDING_PROVIDER` | No (default `voyage`) | Embedding backend: `voyage` (MongoDB's Voyage AI) or `openai` |
| `VOYAGE_API_KEY` | For Vector Search (voyage provider) | Voyage AI key; used against `https://ai.mongodb.com/v1/embeddings` |
| `OPENAI_API_KEY` | For Vector Search (openai provider) | OpenAI API key with access to the configured embedding model |
| `EMBEDDING_MODEL` | No | Override the model. Defaults: `voyage-4-lite` (voyage), `text-embedding-3-small` (openai) |
| `EMBEDDING_DIMENSIONS` | No | Override vector dimensions. Defaults: 1024 (voyage), 1536 (openai). Must match the model and the Atlas vector index |
| `PORT` | No (default 3001) | Backend port |
| `VITE_API_URL` | No (default `http://localhost:3001`) | Frontend API origin without a trailing slash. The client appends `/api` |
| `SEED_FORCE` | No | Setting this to `1` lets `pnpm seed` delete all existing notes in the target collection. Leave it unset for normal use |
| `MONGODB_DB` | No (default `inkleaf`) | Database name |
| `SQLITE_PATH` | No (default `backend/data/inkleaf.db`) | Local offline store location |
| `SYNC_INTERVAL_MS` | No (default 15000) | Background sync tick interval |
| `HYBRID_TEXT_WEIGHT` | No (default 0.4) | `$rankFusion` weight for the full-text sub-pipeline |
| `HYBRID_VECTOR_WEIGHT` | No (default 0.6) | `$rankFusion` weight for the vector sub-pipeline |

Stop the backend before changing `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL` or `EMBEDDING_DIMENSIONS`. Follow [Switching providers in AGENTS.md](../../../AGENTS.md#switching-providers) to verify the target and run `pnpm reembed`.

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Cmd+N | Create a new note (focuses the title input) |
| Cmd+K | Open the search palette |
| Cmd+/ | Show keyboard shortcuts |
| Cmd+E / Cmd+Shift+E | Switch to edit / preview |
| Cmd+Shift+F | Format Markdown |
| ↑ / ↓ and Enter | Navigate and select search results |
| Cmd+Shift+T | Toggle light/dark theme |
| Cmd+\ | Toggle sidebar |
| ↑ / ↓ | Previous / next note when the note list is focused |
| Cmd+O | Import a Markdown file as a new note (desktop menu accelerator) |
| Cmd+S | Export the active note as a Markdown file (desktop menu accelerator) |
| Escape | Close command palette |

On macOS, Cmd with Shift can still produce lowercase letters. Use `e.key.toLowerCase()` and check `e.shiftKey` separately, as described in [AGENTS.md](../../../AGENTS.md#implementation-conventions).
