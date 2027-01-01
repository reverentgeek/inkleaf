<p align="center">
  <img src="docs/inkleaf-logo.svg" width="120" alt="Inkleaf logo" />
</p>

# Inkleaf

A desktop Markdown note-taking knowledge base built with **Tauri v2**, **React**, and **MongoDB Atlas**.

![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)

## Why another notes app?

I've been living in Markdown for years. I wanted a personal note app that fully supported Markdown syntax, and an excuse to play around with [Tauri](https://v2.tauri.app/) (JavaScript + Rust alternative to Electron.js for building desktop apps) and [MongoDB Atlas](https://www.mongodb.com/products/platform). So, Inkleaf was born.

> **Note:** Inkleaf is a personal project and a demo, not a product. It's a single-user desktop app built in my spare time, and it's developed on macOS, so Windows and Linux are under-tested. Poke around, borrow what you like, but maybe don't move your life's work into it just yet 😬

## What it looks like

Here's the editor, the tag sidebar, and the semantic "Related" panel, in both themes (`Cmd+Shift+T` toggles):

![Inkleaf in dark theme](docs/screenshot-dark.png)

![Inkleaf in light theme](docs/screenshot-light.png)

## Features

- **Markdown Editor**: CodeMirror-powered editor with live preview, syntax highlighting, and auto-save
- **Version history** keeps earlier versions available offline and syncs them through Atlas for recovery on another device.
- **Linked notes**: type `[[` to link notes, see what links back, and repair broken links. It all works offline, and links survive a rename
- **Portable library**: export every note as Markdown in one ZIP archive, and preview an import before anything is written
- **Favorites and Split view**: star the notes you use most, and edit next to a live preview
- **Hybrid search**: one search box, both retrievers. `$rankFusion` runs `$search` and `$vectorSearch` in a single aggregation and merges them with reciprocal rank fusion, so a query finds notes by keyword *and* by meaning
- **Atlas Search**: full-text with fuzzy matching, autocomplete, and highlighted results via the `$search` aggregation stage
- **Atlas Vector Search**: embeddings and `$vectorSearch` power the semantic half of hybrid search, plus a related notes panel. Pick your embedding provider: MongoDB's **Voyage AI** `voyage-4-lite` (the default) or OpenAI `text-embedding-3-small`
- **Offline-first**: every note lives in a local SQLite store, so you can read and write with no connection. Changes sync to Atlas on their own once you're back (last write wins), and search falls back to SQLite FTS5 while you're offline
- **Desktop app**: a native window via Tauri v2, light and dark themes, and a keyboard-driven workflow

## How the pieces fit together

Three moving parts: a webview, a local Node process, and MongoDB Atlas. The interesting bit is that SQLite (not Atlas) is what the UI reads from, which is what makes the offline story work.

```text
┌─────────────────────────────────┐
│  Tauri v2 Desktop Window        │
│  React + Vite (localhost:5173)  │
│  - Markdown editor (CodeMirror) │
│  - Cmd+K search palette (cmdk)  │
│  - Related notes sidebar        │
└──────────────┬──────────────────┘
               │ fetch (HTTP)
               ▼
┌─────────────────────────────────┐
│  Node.js / Express (port 3001)  │
│  - Notes CRUD (SQLite-backed)   │
│  - Hybrid search ($rankFusion)  │
│  - Atlas Search pipelines       │
│  - Vector Search pipelines      │
│  - Embeddings (OpenAI / Voyage) │
│  ┌───────────────────────────┐  │
│  │  SQLite (node:sqlite)     │  │
│  │  - offline source of truth│  │
│  │  - FTS5 offline search    │  │
│  └─────────────┬─────────────┘  │
│                │ background sync│
└────────────────┼────────────────┘
                 │ MongoDB Driver
                 ▼
┌─────────────────────────────────┐
│  MongoDB Atlas                  │
│  - notes collection             │
│  - Atlas Search index           │
│  - Vector Search index          │
└─────────────────────────────────┘
```

Want the full story? [Saving a note](docs/save-note.md) and [hybrid search](docs/hybrid-search.md) trace a single action all the way through the stack.

## What you'll need

- [Node.js](https://nodejs.org/) 22.24 or newer for built-in SQLite, the MongoDB driver and the frontend build tools. CI uses Node 24.
- [pnpm](https://pnpm.io/)
- A [MongoDB Atlas](https://www.mongodb.com/atlas) cluster running **MongoDB 8.0 or newer**, which is what `$rankFusion` needs. The free M0 tier is plenty for following along. On an older cluster, hybrid search degrades to plain full-text search instead of breaking.
- [Rust](https://www.rust-lang.org/tools/install), but only for the desktop window. See below.
- Optional: an embedding provider API key if you want the semantic half of search, either a MongoDB [Voyage AI](https://www.mongodb.com/products/platform/voyage-ai) key (the default) or an [OpenAI API key](https://platform.openai.com/). Editing, syncing, and keyword search all work fine without one.

### Do I need Rust?

Only for the desktop window (`pnpm dev:tauri`). Browser mode (`pnpm dev`) runs the exact same app in a tab with no Rust in sight, which is the faster way to kick the tires.

```bash
# Official installer (rustup)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Or with Homebrew on macOS
brew install rust
```

> **Pro tip:** On macOS you'll also want the Xcode Command Line Tools (`xcode-select --install`). The desktop app needs macOS 13.3 or later.

The first `pnpm dev:tauri` compiles every Tauri crate and takes a few minutes. Coffee break. Later builds take seconds.

## Getting started

Five steps: clone, configure, index, seed, run.

### Step 1: Clone and install

```bash
git clone https://github.com/reverentgeek/inkleaf.git
cd inkleaf
pnpm install
```

### Step 2: Configure the environment

```bash
cp .env.example .env
```

Open `.env` and add your Atlas connection string, plus an embedding key if you want the semantic half of search:

```bash
MONGODB_URI=mongodb+srv://username:password@cluster.mongodb.net/inkleaf?retryWrites=true&w=majority

# Embeddings. Pick a provider (voyage is the default). Only the matching key is needed.
EMBEDDING_PROVIDER=voyage
VOYAGE_API_KEY=...

# ...or use OpenAI instead:
# EMBEDDING_PROVIDER=openai
# OPENAI_API_KEY=sk-...
```

One thing that trips up most people, me included: make sure your current IP address is in the Atlas **Network Access** IP Access List. Otherwise you'll get a connection timeout that looks like a bug in the app.

#### All the configuration options

| Variable | Required | Description |
| --- | --- | --- |
| `MONGODB_URI` | Yes | Atlas connection string |
| `EMBEDDING_PROVIDER` | No (default `voyage`) | Embedding backend: `voyage` (MongoDB Voyage AI) or `openai` |
| `VOYAGE_API_KEY` | For Vector Search (voyage) | Voyage AI key, used against `https://ai.mongodb.com/v1/embeddings` |
| `OPENAI_API_KEY` | For Vector Search (openai) | OpenAI API key with `text-embedding-3-small` access |
| `EMBEDDING_MODEL` | No | Override the model. Defaults: `voyage-4-lite` (voyage), `text-embedding-3-small` (openai) |
| `EMBEDDING_DIMENSIONS` | No | Override vector dimensions. Defaults: `1024` (voyage), `1536` (openai). Must match both the model and the Atlas vector index |
| `HYBRID_TEXT_WEIGHT` | No (default `0.4`) | Weight for the full-text half of `$rankFusion` |
| `HYBRID_VECTOR_WEIGHT` | No (default `0.6`) | Weight for the vector half of `$rankFusion` |
| `MONGODB_DB` | No (default `inkleaf`) | Database name |
| `PORT` | No (default `3001`) | Backend port |
| `SQLITE_PATH` | No (default `backend/data/inkleaf.db`) | Where the local offline store lives |
| `SYNC_INTERVAL_MS` | No (default `15000`) | How often the background sync ticks |

> **Note:** thinking of switching embedding providers later? OpenAI (1536 dimensions) and Voyage (1024) vectors aren't interchangeable. After changing `EMBEDDING_PROVIDER`, stop the app and run `pnpm reembed`, which rebuilds the vector index when the dimensions change, re-embeds every note with the new provider, and makes sure the full-text index survived the process.

### Step 3: Create the indexes

```bash
pnpm create-indexes
```

This creates missing Atlas Search and Vector Search indexes. Wait for both indexes to show **Ready** in Atlas before using hybrid search.

**Upgrading to 1.8.0** — Run the same command on your existing library. It adds `updatedAt`, `deletedAt` and `tags` to `notes_vector_index` in place so filters apply before vector ranking. Atlas rebuilds the index in the background. Existing embeddings stay intact. You can skip the sample seed step when upgrading.

### Step 4: Seed some sample data

```bash
pnpm seed
```

That drops in 17 sample notes about MongoDB, React, TypeScript, and friends. If your embedding provider key is set, it generates vector embeddings for each one too, which is what makes hybrid search interesting on a fresh install.

> **Heads up:** seeding an empty database is uneventful. Re-seeding deletes every existing note and its revision history first, so if the `notes` collection already has data, the script refuses and makes you type `pnpm seed --force`. That guard exists because I once clobbered my own notes.

### Step 5: Run it

Desktop window:

```bash
pnpm dev:tauri
```

Browser only:

```bash
pnpm dev
```

Then open [http://localhost:5173](http://localhost:5173) and start typing. `Cmd+N` makes a new note.

## Searching your notes

Press `Cmd+K` or `Ctrl+K` and type a phrase. Use the arrow keys to select a result and Enter to open it.

- **Filters** narrows results and title suggestions. Enter comma-separated tags to match any of them, including their descendants. For example, `garden` includes `garden/spring`. **Modified from** and **Through** include both dates in your local time zone. **Clear filters** keeps your search text.
- To reuse a search, open **Filters**, name the query and choose **Save**. Select a saved name to run it again or use its delete button to remove it. Saved searches stay in the current browser or desktop profile and do not sync between devices.
- **Why?** shows how a note ranked. Click it or use Tab and then Enter or Space to see the keyword and semantic contributions when available. If Inkleaf switches to keyword search, the palette explains why and where it searched.

The [search walkthrough](docs/hybrid-search.md) shows how Inkleaf checks the numbers against MongoDB’s score.

## Saving and recovering edits

**Saved locally** means the local server has written the note to SQLite. Cloud sync runs separately. After an interrupted save, open the same browser or desktop profile to recover your draft. Choose **Retry** to finish saving or **Save as copy** to keep a separate version if the original changed elsewhere. [How note saving works](docs/save-note.md) explains the recovery limits.

Choose **Version history** from the **⋯** menu to compare a previous version with the saved note. **Restore as copy** creates a new note. **Replace current note** requires confirmation and keeps the displaced version in history. Resolve any pending draft before replacing the saved note.

Inkleaf keeps up to 50 snapshots per note, grouping ordinary edits into five-minute intervals. History starts with edits made after upgrading. Atlas sync uploads recent snapshots first. Older versions can take several cycles to reach other devices. If revision uploads fail, note content can still sync while history stays queued on the original device. A lost device cannot supply edits that never synced. Permanent deletion removes history too, so keep a separate backup. See [revision history](docs/save-note.md#revision-history) for storage and upgrade details.

## How offline mode works

Your notes live in a local SQLite database (`backend/data/inkleaf.db`) and the app always reads from there. Atlas gets updated in the background, which means the UI never waits on the network:

- **Edit anywhere, sync later**: create, edit, and delete offline. A background engine pushes to Atlas when a connection comes back, and pulls remote changes down, so two machines pointed at the same cluster stay in step.
- **Conflicts**: settled per note, newest `updatedAt` wins.
- **Offline search**: search quietly falls back to SQLite FTS5, highlights included. You lose the semantic half, since generating a query embedding means calling an API, but keyword matching keeps working and the UI says so.
- **Status indicator**: the cloud icon in the header shows sync state and how many changes are pending. Click it to force a sync (`POST /api/sync/now`).
- **Switching clusters**: point `MONGODB_URI` somewhere new and the app re-seeds that cluster from your local store, rather than reading an empty remote as "the user deleted everything."

## Keyboard shortcuts

| Shortcut | Action |
| ---------- | -------- |
| `Cmd+N` | New note |
| `Cmd+K` | Open command palette (hybrid search) |
| `Cmd+E` | Switch to edit mode |
| `Cmd+Shift+E` | Switch to preview mode |
| `Cmd+Shift+T` | Toggle light/dark theme |
| `Cmd+\` | Toggle sidebar |
| `↑` / `↓` | Previous / next note in list |
| `Cmd+Shift+F` | Format |
| `Cmd+O` | Import Markdown file (desktop app) |
| `Cmd+S` | Export this note (desktop app) |
| `Cmd+/` | Show keyboard shortcuts |
| `Escape` | Close dialog / command palette |

## Tech stack

| Layer | Technology |
| ------- | ------------ |
| Desktop | Tauri v2 |
| Frontend | React 19, Vite 8, Tailwind CSS 4 |
| Editor | CodeMirror (`@uiw/react-codemirror`) |
| Preview | react-markdown, remark-gfm, rehype-highlight |
| Command Palette | cmdk |
| State | Zustand |
| Icons | Lucide React |
| Backend | Express 5, TypeScript |
| Database | MongoDB Atlas (Node.js driver v7) |
| Local store | SQLite via the built-in `node:sqlite` module (FTS5) |
| Embeddings | Voyage AI `voyage-4-lite` or OpenAI `text-embedding-3-small` |

## Docs

See the [release notes](CHANGELOG.md) for upgrade guidance and the [release plan](docs/release-plan.md) for implementation steps and verification criteria.

The [`docs/`](docs/) folder has walkthroughs of how the app actually works today ([saving a note](docs/save-note.md), [hybrid search](docs/hybrid-search.md)), plus a few exploratory sketches of directions Inkleaf *could* go. Those sketches are labeled **possible future ideas**, and none of it is planned, scheduled, or built.

## Contributing

Bug reports and fixes are very welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, scope, and what to check before opening a pull request. Found a security problem? Please [report it privately](SECURITY.md) instead of filing a public issue. Everyone here follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## More info

- [Tauri v2 docs](https://v2.tauri.app/)
- [MongoDB Atlas Search docs](https://www.mongodb.com/docs/search/)
- [MongoDB Atlas Vector Search docs](https://www.mongodb.com/docs/vector-search/)
- [Hybrid search with `$rankFusion`](https://www.mongodb.com/docs/vector-search/hybrid-search/hybrid-search-overview/)

## License

[MIT](LICENSE)
