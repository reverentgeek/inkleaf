# Project Structure

A quick tour of how the repo is laid out and which piece does what. It's a pnpm
workspace with two apps, `backend/` and `frontend/`, shared libraries in
`packages/note-links/` and `packages/library-archive/`, plus a Tauri shell
nested inside the frontend.

## Shared note links (`packages/note-links/`)

`@inkleaf/note-links` parses and writes the note-link syntax planned for 1.9.0:
`[[Title]]` for an unbound title reference and
`[Label](inkleaf:note/<id>)` for a link bound to one note. It uses the same
micromark GFM parser as the preview, so code, raw HTML, images and external
links stay literal. It returns occurrences with exact UTF-16 offsets, escapes
labels, applies validated range replacements and normalizes titles for
suggestions without binding anything. `src/fixtures.ts` holds fixtures that
the package, backend and Chromium tests share.

## Shared library archive (`packages/library-archive/`)

`@inkleaf/library-archive` defines library archive format v1: the manifest
types, the export API shapes, filename rules, size limits and
`validateLibraryManifest`. `src/import.ts` adds the import contract: chunk
sizes, fingerprints, the framed note request and the job and receipt shapes.
The `./reader` entry reads and verifies an archive with its ZIP safety checks.
Express and the webview both use the package, so both sides check the same
contract. `src/fixtures.ts` holds the round-trip bodies and the two reference
large notes the backend, Chromium and desktop tests share. See
[library export](library-export.md) and [library import](library-import.md).

## Building the shared packages

Consumers import each package's compiled, gitignored `dist/`. Every root,
backend and frontend script that needs them runs
`pnpm --filter "@inkleaf/*" build` first. That build is incremental, so repeating it is cheap. The package's
`prepare` script also builds it during a fresh `pnpm install`, but not when
`node_modules` is already up to date. If you run tests or scripts directly,
for example with `node --test`, `pnpm --filter backend exec tsx` or an IDE,
run that build command yourself after switching branches or editing a
package.

## Backend (`backend/`)

A Node.js and Express 5 API on `localhost:3001`, written in TypeScript. It binds
to `127.0.0.1` only, since it has no authentication and is meant purely for the
local app to talk to.

The thing to know before reading any of it: **SQLite is the source of truth, not
Atlas.** Every read and write hits a local SQLite database
(`backend/data/inkleaf.db`, using the built-in `node:sqlite` module), and a
background sync engine moves changes to and from MongoDB Atlas. That's what
makes the app work on a plane.

Route groups:

- `/api/notes`: notes CRUD, served from SQLite. Also the trash endpoints, since
  delete is a soft delete: `GET /trash`, `POST /:id/restore`,
  `DELETE /:id/permanent` (plain `DELETE /:id` just moves a note to the trash).
- `/api/search`: the one search endpoint, plus autocomplete. Hybrid by default:
  `$rankFusion` merges an Atlas Search `$search` over title, markdown, and tags
  with a `$vectorSearch` over embeddings. It degrades a rung at a time, to
  text-only `$search` when no embedding is available and to SQLite FTS5 when
  Atlas is unreachable, so search keeps working offline. Embeddings come from
  Voyage AI `voyage-4-lite` (1024 dimensions, the default) or OpenAI
  `text-embedding-3-small` (1536).
- `/api/semantic`: just the "related notes" lookup now, note-to-note similarity
  with `$vectorSearch`. Online only, because it needs Atlas and an embedding
  provider.
- `/api/links`: the offline note-link index. `GET /api/notes/:id/links` returns
  a note's outgoing links, grouped backlinks and indexing status.
  `GET /api/links/unresolved` pages unbound, unavailable and malformed references,
  `GET /api/links/status` reports progress and `POST /api/links/rebuild`
  reparses every note in the background.
- `/api/sync`: reports sync status, and `POST /api/sync/now` forces a sync tick.
- `/api/library`: library export and import jobs. `POST /exports` snapshots saved
  notes, `GET /exports/:id?cursor=` pages through the snapshot once and
  `DELETE /exports/:id` releases it. The webview builds the ZIP. For import,
  `POST /imports/preview` compares archived metadata without writing,
  `POST /imports` opens a job, batches and 1 MiB chunks stage the bodies and
  `POST /imports/:id/commit` inserts every note in one transaction.
- `/api/health`: a liveness check the frontend uses to tell online from offline.

Inside `src/`:

| Path | What lives there |
| --- | --- |
| `app.ts` and `index.ts` | Express routes and process startup, separated for isolated tests |
| `db/sqlite.ts` | Local store, schema, and additive migrations |
| `db/connection.ts` | Atlas client, with a fast-fail 5s server selection timeout |
| `db/search-indexes.ts` | Shared Atlas Search and Vector Search index definitions |
| `services/sync.service.ts` | The background push/pull engine and conflict resolution |
| `services/notes.service.ts` | Notes CRUD against SQLite |
| `services/links.service.ts` | Background link indexing, backlinks and unresolved references |
| `services/parser-process.ts` | Child process that parses note bodies for indexing and import, with a fixed heap |
| `services/library-export.service.ts` | Snapshot jobs for library export, held in TEMP tables |
| `services/library-import.service.ts` | Import preview, staged uploads in TEMP tables, ID mapping and the atomic commit with its receipt |
| `services/local-search.service.ts` | Offline SQLite FTS5 search |
| `services/search.service.ts` | The strategy ladder: hybrid, then text-only, then local |
| `services/hybrid-search.service.ts` | `$rankFusion` over `$search` + `$vectorSearch`, and highlight harvesting |
| `services/snippet.ts` | Synthesized highlights for vector-only hits |
| `services/semantic.service.ts` | `$vectorSearch` pipeline for related notes |
| `services/embeddings.ts` | Pluggable embedding provider (Voyage or OpenAI) |

`backend/scripts/` holds three CLI utilities: `seed.ts` (sample notes),
`create-indexes.ts` (Atlas Search and Vector Search indexes), and `reembed.ts`
(re-embed everything after switching providers).
The `benchmark-*.ts` scripts and `rehearse-upgrade.ts`, which runs an older
built copy against the current one, use temporary stores.
`frontend/scripts/benchmark-editor.mjs` compares typing and saving between two
builds.

## Frontend (`frontend/`)

A React 19, Vite 8, and Tailwind CSS 4 app. This is the whole UI, and it runs
identically in a browser tab or inside the Tauri window.

- **Three-column layout**: the sidebar (tag tree and note list), the main pane,
  and a related notes panel on the right. The main pane holds *either* the
  CodeMirror editor or the rendered Markdown preview, which swap via `viewMode`
  (`Cmd+E` and `Cmd+Shift+E`), rather than sitting side by side.
- **Command palette** (cmdk) for search (`Cmd+K`). One mode: the backend fuses
  keyword and semantic results, and each result badges which retriever found
  it.
- **Zustand** for state (`stores/appStore.ts`), a typed fetch client
  (`api/client.ts`) for every backend call, and hooks for the rest: `useNotes`,
  `useSearch`, `useSyncStatus` (polls sync state for the header indicator), and
  `useImportExport`.
- **Light and dark themes** through CSS custom properties, toggled with
  `Cmd+Shift+T` and persisted to `localStorage`.
- `lib/markdownFile.ts` and `lib/fileIO.ts` handle Markdown import and export,
  including YAML frontmatter. Single-note import and export are entirely
  frontend-side, with no backend endpoints involved.
- `lib/libraryExport.ts` and `components/LibraryExportDialog.tsx` export the
  whole library as a ZIP with fflate. `lib/fileIO.ts` supplies the browser
  download and the native temporary-file writer.
- `lib/libraryImport.ts` and `components/LibraryImportDialog.tsx` read an
  archive, preview it, then upload and commit the chosen notes. `lib/fileIO.ts`
  supplies the file input and the native binary read.

Running `pnpm dev` serves this at `localhost:5173` in your browser.

## Tauri desktop shell (`frontend/src-tauri/`)

A Tauri v2 project nested inside the frontend workspace, which wraps the React
app into a native desktop application instead of a browser tab.

The Rust side is small but not empty. `lib.rs` builds the **native menu** and
emits events the webview listens for (`show-keyboard-shortcuts`, `menu-import`,
`menu-export`, `menu-export-library`, `menu-import-library`), registers the `dialog` and `fs` plugins that make desktop file
import and export work, and exposes one command, `open_external`. Tauri itself
handles:

- **Window management**: a 1400x900 window (minimum 900x600) loading the React
  app from the Vite dev server on `localhost:5173`, or from the production build
  in `../dist`.
- **Security**: a Content Security Policy that keeps local network access to
  `localhost:3001` and the Tauri IPC channel. When the app is launched with
  `INKLEAF_BACKEND_PORT`, it allows only that port instead. Filesystem access is scoped to
  `$HOME/**` in `capabilities/default.json`. Library export adds `open`,
  `stat`, `rename` and `remove` only for `$HOME/**/*.inkleaf-partial`
  temporary files, plus `write` on an open file handle. The save dialog
  grants the chosen destination. Library import adds `read-file` with no
  path of its own, so it reads only the file the open dialog granted.
- **Bundling**: packaging the app with platform icons for distribution.
- **Dev orchestration**: `beforeDevCommand` runs `pnpm dev`, so a single
  `pnpm dev:tauri` starts the backend, Vite, and the native window together.

The `target/` directory inside `src-tauri` is just the Cargo build cache. It's
gitignored, and `pnpm clean` deletes it when it gets large.

`pnpm build:standalone` builds an app that carries its own backend, so it needs
neither Node nor a separate server. It works on Apple silicon Macs with macOS
13.5 or later. `backend/scripts/build-sidecar.ts` downloads a pinned Node,
checks its SHA-256 and bundles the backend. `src/sidecar.rs` starts the backend,
passes its port to the page, restarts it if it stops and ends it on quit.

This app keeps its notes in `~/Library/Application Support/com.inkleaf.app/`,
**not** in `backend/data/`.
While that library has no notes, the app offers at each launch to copy an
existing one. The copy keeps notes, Trash, version history and note IDs, and
the original isn't changed. Favorites, saved searches and unsaved drafts
belong to the browser or app profile, so they come along only if you used the
packaged app before.

For Atlas sync and embeddings, put a `.env` file in that folder. With the same
cluster settings as before, sync carries on where it was.
`PORT` and `SQLITE_PATH` in it are ignored.

The backend's output goes to `~/Library/Logs/com.inkleaf.app/backend.log`, which
starts over at 1 MB and keeps one older file, `backend.old.log`. It holds error
types, codes and note IDs, but not note text, titles or connection strings.

## How it all connects

```text
pnpm dev:tauri
│
├── Express backend (127.0.0.1:3001)
│     ├── SQLite (source of truth, FTS5 offline search)
│     └── background sync ──► MongoDB Atlas ($search, $vectorSearch)
│
└── Tauri native window
      └── loads the React app (localhost:5173)
            └── fetches from the backend over HTTP
```

The backend and frontend are independent processes started together by
`concurrently`. Tauri is only the desktop container, so all the application
logic lives in React and Express.

Want more depth? [save-note.md](save-note.md) and
[hybrid-search.md](hybrid-search.md) trace a single user action all the way
through this stack.
