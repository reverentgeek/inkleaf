# Inkleaf release notes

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
