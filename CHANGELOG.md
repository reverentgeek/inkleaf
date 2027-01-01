# Inkleaf release notes

## 1.10.0 · A calmer interface and a standalone Mac build

- **A cleaner window.** The header and note toolbar are now one bar. Format, version history, import, export, theme and shortcuts are in the **⋯** menu. The editor uses the app's own colors, text is easier to read in both themes, and JetBrains Mono comes with the app.
- **Simpler link repair.** The link dialog is one list. Choose a note to link it, or choose **Create** to make a new one. If the title is already taken, **Create another** makes that clear first.
- **A shorter import review.** Each kind of note has one line and one choice, and you can open it to choose note by note. Changed notes come first. The import rules are the same.
- **Safer confirmations.** Delete confirmations start on **Cancel**, so Return no longer deletes. In Trash, **Restore** is the main button.
- **No sync messages without Atlas.** If you haven't set up Atlas, Inkleaf no longer shows a sync status or says it's offline.
- **A standalone Mac app you can build.** On Apple silicon with macOS 13.5 or later, `pnpm build:standalone` makes an app that runs its own backend, so you don't start a server. On first launch it offers to copy your existing library and leaves the original unchanged. This release doesn't include a ready-made download.

**Revision history** is now called **Version history**. What it stores hasn't changed.

### Upgrading from 1.9.1

Inkleaf now needs **Node.js 22.24 or newer**, because of the updated MongoDB driver. It was 22.13. The pnpm version has changed too, and is pinned in `package.json`.

Stop the app and backend, back up the SQLite database with its `-wal` and `-shm` files, update the source and run `pnpm install --frozen-lockfile`. The database format and Atlas indexes haven't changed, so you can go back to 1.9.1 without changing the database.

The standalone app keeps its own copy of your library in `~/Library/Application Support/com.inkleaf.app/`. Notes you edit there don't appear in the original library unless both sync with the same Atlas database.

## 1.9.1 · Accurate semantic search and clearer startup errors

- **No matches on outdated text.** Editing a note on a device without an embedding key used to leave its old embedding in Atlas, so semantic search and related notes could match text you had already changed. Inkleaf now removes the old embedding when it syncs the change.
- **A clear message when the port is taken.** The backend now tells you the port is already in use and exits. Before, it reported that it was running, served nothing and kept syncing in the background.

A note edited on a device without a key stays out of semantic search until you change its text or restore it from Trash on a device with one. Keyword search still finds it. If your embedding provider is unavailable, an edited note leaves semantic search until Inkleaf can embed it again.

### Upgrading from 1.9.0

Stop the app and backend, back up the SQLite database with its `-wal` and `-shm` files, update the source and run `pnpm install --frozen-lockfile`. The database format and Atlas indexes haven't changed.

The upgrade doesn't repair embeddings that were already outdated. If you have edited notes on a device without a key, stop the backend and run `pnpm reembed` once on a device that has one. It embeds every note again, so your provider may charge for it.

Update every device that syncs, because 1.9.0 can still leave outdated embeddings behind. You can go back to 1.9.0 without changing the database.

## 1.9.0 · Linked notes and portable libraries

Type `[[` in the editor to link to another note. Links keep working when you rename the note they point to.

- **Follow and repair links.** The **Links** panel lists a note's links, the notes that link back to it and any links that need attention. It works offline. If two notes share a title, you choose which one to link.
- **Star notes and write in Split view.** Favorites and your preferred view stay on the current device. Split shows the editor and preview side by side when the window has room for both.
- **Export your library.** **Export library** saves your notes as Markdown files in one ZIP archive. Trash is left out unless you include it.
- **Import a library.** **Import library** shows what will change before it writes anything, and never overwrites a note. Imported notes get new IDs, and links between them are updated to match. Links to notes missing from the archive stay unresolved until you repair them.
- **Save larger notes.** A note can now hold up to 8 MiB of Markdown.
- **Safer Markdown export.** A failed desktop export no longer damages the file it was replacing. This applies to visible folders inside your home folder. In other places the app writes only new files, and tells you if one may be incomplete. It won't replace a file it can't replace safely, such as a symbolic link or a read-only file. Export with a new name instead.
- **Related notes after a restore.** A note restored from Trash is queued for a new embedding, so semantic search uses its current text. This can add a small charge from your embedding provider.

An archive holds the current saved version of each note. It leaves out revision history, unsaved drafts, favorites and saved searches, so keep a separate backup. See [library export](docs/library-export.md) and [library import](docs/library-import.md).

### Upgrading from 1.8.0

The desktop app now declares macOS 13.3 as its minimum, because its code needs the WebKit that came with that version.

1. Stop the app and backend.
2. Copy the SQLite database along with its `-wal` and `-shm` files, if they exist. The `.db` file alone may be missing recent notes.
3. Update the source and run `pnpm install --frozen-lockfile`.

SQLite migrates the first time the backend starts, then indexes links in the background. No reseeding, re-embedding or Atlas index change is required.

### Going back to 1.8.0

Version 1.8.0 can open an upgraded library. It keeps your links as text but can't follow them, and it can't save any change to a note over its 5 MB limit, including the title or tags. If you edit notes in 1.8.0, version 1.9.0 updates its link and search indexes the next time it starts.

To restore your backup instead, stop both processes and delete the current `.db`, `-wal` and `-shm` files before you copy the backup into place. If an old `-wal` file is left behind, SQLite can bring back the upgraded library. If you sync with Atlas, compare the backup with the remote library before you reconnect.

## 1.8.0 · Explain search results

Press `Cmd+K` or `Ctrl+K` to search, then choose **Why?** next to a result. You can also reach the button with Tab and expand it with Enter or Space.

- **See why a note ranked.** Hybrid results show how keyword and semantic matches contributed to the score when Inkleaf can verify the calculation against MongoDB. If search switches to Atlas text or offline SQLite, the palette explains why, even when there are no results.
- **Narrow the search.** Open **Filters** to match any of several tags, including nested tags, and set an inclusive range of local calendar dates. The same filters apply to title suggestions. Vector search now chooses its 40 closest candidates from eligible notes, so out-of-range notes can no longer crowd out a relevant semantic match.
- **Reuse a query.** Give a search a name under **Filters** and choose **Save** to keep its text, tags and dates in the current browser or desktop profile. Saved searches stay on that device. Clearing profile storage removes them.

### Upgrading from 1.7.0

Stop the app and backend, update the source and run `pnpm install --frozen-lockfile`. For Atlas libraries, verify the target database and run `pnpm create-indexes` once per database. Wait for both indexes to show **Ready** in Atlas. The command adds `updatedAt`, `deletedAt` and `tags` to the existing vector index in place. Keyword search remains available while the vector index rebuilds.

No reseeding, re-embedding or SQLite migration is required. Offline-only libraries can skip the Atlas step. See the [search walkthrough](docs/hybrid-search.md) for ranking examples and filter behavior.

## 1.7.0 · Revision history

Open **History** above the editor to compare an earlier version of a note with the last saved version. You can do this offline while the local Express server is running.

- **Restore as copy** creates a separate note. **Replace current note** asks for confirmation and preserves the displaced version. A pending draft or a newer edit blocks replacement.
- Inkleaf keeps up to 50 snapshots per note, including the title, Markdown, tags and notebook. Ordinary autosaves share a five-minute editing interval. Snapshots stay out of search results and embedding jobs.
- Atlas sync uploads recent snapshots first in batches of two. A fresh device connected to the same database can recover synced versions. When two devices save different edits at the same timestamp, the editor refreshes its version without treating the timestamp change as a conflicting edit.
- Moving a note to Trash keeps its history. Permanent deletion and forced reseeding remove the affected notes and their revisions. Keep a separate backup.

### Upgrading from 1.6.3

Stop the backend and back up the SQLite database and any WAL files. Update all devices and run `pnpm install --frozen-lockfile`. SQLite migrates automatically. History starts with changes made after upgrading. No reseeding, re-embedding or Search index rebuild is required.

Cross-device history uploads require MongoDB transactions and read/write access to `note_revisions` in the configured database. If history uploads fail, note content can still sync and snapshots remain queued locally. An offline device can only recover versions it has already stored. See [revision history and storage](docs/save-note.md#revision-history) for details.

## 1.6.3 · Reliability release

### Editing and recovery

- Title, tags and body changes save together. Switching notes or opening Preview immediately keeps your latest text. Markdown export includes edits still waiting to save.
- **Saved locally** means SQLite has acknowledged the note. The cloud icon tracks Atlas separately. If the local server stops, the header identifies it.
- After an interruption, reopen the same browser or desktop profile and select the draft. Choose **Retry** to save against the original version. If another edit won, choose **Save as copy** to keep both versions. Choose **Discard** to drop unsaved edits and return to the saved version. Oversized drafts can be shortened or exported before discarding. Draft recovery uses local webview storage and depends on available space. Clearing site data removes pending drafts.
- If browser storage fills up, new notes still appear and save to SQLite. Typing and saving keep the editor cursor, undo history and Find panel intact.

### Sync and search

- Trash keeps note contents even if the first sync happens after deletion. A remote purge removes clean copies from Trash on other devices. Edits uploaded late can reach devices that have already synced more recent notes.
- The note list can refresh while you type. Sync checks note versions before replacing content, requesting an embedding or attaching it. Search discards superseded requests, supports arrow keys and Enter, and matches literal tag paths including descendants.
- Invalid note fields are rejected. Legacy malformed tags no longer prevent the note list from opening.

### Setup and maintenance

- Before upgrading, stop the backend and back up the SQLite database and any WAL files. Use Node.js 22.13 or newer and run `pnpm install` after updating. A normal upgrade needs no reseeding or re-embedding.
- Seed and index creation now use `MONGODB_DB`. Check the target before a forced seed, which still deletes the target collection's contents.
- Stop the backend before switching providers. Re-embedding prepares vectors before rebuilding the index and keeps unsynced work pending. If a write fails after an index drop, keep the backend stopped and rerun the command after resolving the error. Large libraries need enough memory for the prepared vectors.

See the [implementation plan and release checks](docs/release-plan.md).
