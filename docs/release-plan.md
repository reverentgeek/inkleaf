# Inkleaf implementation and release plan

Inkleaf remains a single-user Markdown notebook. SQLite owns local notes. The desktop webview uses the same Express API as the browser. One search endpoint handles hybrid, text and offline queries.

| Version | Status | User outcome | Depends on |
| --- | --- | --- | --- |
| [1.6.3](#163-reliable-edits-and-sync) | [Released](https://github.com/reverentgeek/inkleaf/releases/tag/v1.6.3) | Recover interrupted edits and trust local save status | 1.6.2 |
| [1.7.0](#170-revision-history) | [Released](https://github.com/reverentgeek/inkleaf/releases/tag/v1.7.0) | Compare and recover saved versions across devices | Reliable version checks in 1.6.3 |
| [1.8.0](#180-explain-search-results) | [Released](https://github.com/reverentgeek/inkleaf/releases/tag/v1.8.0) | Understand why a note ranked and filter results | Consistent retrieval filters in 1.6.3 |
| [1.9.0](#190-linked-notes-and-library-export) | [Released](https://github.com/reverentgeek/inkleaf/releases/tag/v1.9.0) | Connect notes and move a library safely | History and stable note IDs |
| [1.9.1](#191-outdated-embeddings-and-startup-errors) | [Released](https://github.com/reverentgeek/inkleaf/releases/tag/v1.9.1) | Search current text and see why the backend didn't start | 1.9.0 |
| [1.10.0](#1100-calmer-interface-and-standalone-mac-build) | [Released](https://github.com/reverentgeek/inkleaf/releases/tag/v1.10.0) | Work in a simpler window and build a Mac app that needs no server | 1.9.1 |
| [2.0.0](#200-standalone-desktop-installation) | Planned | Install and run without starting a development server | Tested backup and restore |

Versions after 1.10.0 describe the proposed order of work. Dates depend on passing the checks below.

## 1.6.3 Reliable edits and sync

1. **Protect local writes.** Validate note input, tolerate legacy tag data and compare the editor's base timestamp in the SQLite update. Advance the timestamp even for two writes in the same millisecond. Return HTTP 409 on a stale write. Keep partial updates compatible with older clients.
2. **Make drafts recoverable.** Capture title, tags and Markdown together. Journal a draft per note in webview storage, serialize writes per ID and show the local result independently of cloud sync. Expose Retry for failed or interrupted writes and Save as copy for conflicting edits. Preview and export use the current draft.
3. **Reconcile devices.** Protect remote writes with the observed version. Sync complete trash records, repair marker-only records when a local copy exists and remove clean trash after a remote purge. Compare remote ID and timestamp pairs with SQLite, then fetch only new or updated bodies. Guard the final SQL write against a concurrent local edit.
4. **Protect semantic search.** Write vectors only for the matching note version. Precompute and validate replacement embeddings before dropping an incompatible index. Stop on failures and retain pending work. Respect the configured database in all maintenance scripts.
5. **Make search predictable.** Cancel both requests on query changes, enable keyboard result selection and match literal hierarchical tags in SQLite and each Atlas retriever. Keep the standalone highlight aggregation, 40 candidates per retriever and 20 final results.
6. **Prevent regressions.** Run API, sync, maintenance and browser tests along with TypeScript and Rust checks. Review each change against the failure it addresses. See the [release notes](../CHANGELOG.md) and [save walkthrough](save-note.md).

### Verification before publishing

Run `pnpm test:release` on macOS with Docker running. Local and CI checks use fresh Atlas Local containers with synthetic vectors. Neither requires access to a hosted cluster. See [test setup and isolation](../CONTRIBUTING.md#atlas-integration-tests).

- [x] Install from the frozen lockfile, build both workspaces and check the locked Rust build. Verify all six version fields, backend behavior and browser regressions.
- [x] Launch Tauri, switch notes before autosave, stop Express and verify draft preview and export. Force the app to quit, reopen the same profile and retry the recovered draft. Verify SQLite content. The test supplies the file destination and exercises the native write.
- [x] Sync two temporary SQLite stores with a fresh Atlas Local database. Verify late and competing edits, offline creation followed by trash, restore, purge and reconciliation from a fresh third store.
- [x] Verify Atlas Local text and hybrid results for a literal parent tag, vector-only hits, highlights, trash exclusion and SQLite fallback. Simulate an embedding provider interruption, verify the original vectors and index survive, then retry the dimension change with synthetic vectors.
- [x] Review the changes and release notes. Verify that the native and Atlas Local checks pass before tagging and publishing.

**Upgrade and rollback.** Stop the backend and back up the SQLite store, including any WAL files, before switching builds. This patch replaces the FTS update trigger without changing note columns. No seed or re-embedding is needed for a routine upgrade. Resolve or export recovered drafts before a downgrade because older builds ignore them. Keep Atlas sync stopped during any restore until the remote identity and pending local rows have been checked. A rollback cannot undo a remote purge.

## 1.7.0 Revision history

1. Save the previous title, Markdown, tags and notebook in the SQLite transaction that changes a note. Group local autosaves into five-minute intervals. Preserve displaced edits when devices disagree.
2. Sync snapshots to a separate MongoDB `note_revisions` collection. Replicate the latest 50 versions per note to each device. Keep snapshots out of search and embedding jobs. Preserve history in Trash and remove it on permanent deletion.
3. Show saved versions and timestamps in **History**. Compare Markdown side by side. Restore as a new note by default. Require confirmation and an unchanged version for replacement. See [storage and recovery](save-note.md#revision-history).

**Release checks**

- [x] Open a 1.6.3 library twice without duplicating notes or revisions. Verify offline comparison, copy restoration and guarded replacement, including stale edits and pending drafts.
- [x] Recover a displaced edit on a fresh device through Atlas Local. Verify a 50-snapshot backlog drains in small batches and a permanent purge removes history across devices.
- [x] Verify that a rejected history transaction leaves the note synced and its snapshots queued for retry. Simulate missing index permissions and standalone MongoDB.

**Upgrade and rollback.** Follow the [1.7.0 release notes](../CHANGELOG.md#upgrading-from-163) and keep the pre-upgrade backup. Before downgrading, export any earlier versions you need as separate Markdown files. Version 1.6.3 cannot display or sync history. Restoring a backup replaces local changes since the backup and cannot reverse a remote purge.

## 1.8.0 Explain search results

1. Extend the common search result with optional explanation data. Reuse positive pipeline ranks and configured weights to show each contribution to reciprocal rank fusion. Preserve existing badges and server-side fallback.
2. Add an expandable explanation, a compact fallback reason and filters for tag and modification date. Save named queries locally. Keep provider keys, connection details and raw errors out of diagnostics.
3. Add fixed demo queries and expected properties for keyword-only, vector-only and overlapping results. Compare response size and latency against 1.6.3.

See the [Atlas Local demo queries](hybrid-search.md#search-demo) and the [SQLite comparison with 1.6.3](hybrid-search.md#local-search-benchmark).

**Release checks**

- [x] Verify keyword-only, semantic-only and overlapping contributions against MongoDB’s fused score within an absolute tolerance of `1e-9`.
- [x] Inspect explanations with the keyboard and confirm that text-only and offline search remain usable without vector metadata. Check saved searches across reloads, a daylight saving transition and unavailable browser storage.
- [x] Retrieve a semantic match beyond the unfiltered top 40. Verify tag descendants, missing and null deletion markers, trash exclusion and filter fields after an index rebuild.

**Upgrade and rollback.** Follow the [1.8.0 upgrade instructions](../CHANGELOG.md#upgrading-from-170). Version 1.7.0 can use the expanded vector index. To roll back, stop both processes and restore the previous source and dependencies. Keep the existing index and profile storage. Version 1.7.0 ignores saved searches.

## 1.9.0 Linked notes and library export

Follow the [detailed 1.9.0 implementation plan](implementation-plan-1.9.0.md) for milestones, link and archive formats, duplicate handling, test fixtures and rollback.

1. Parse wiki links outside code spans and fences. Index outgoing and incoming links locally by stable ID. Offer a picker for duplicate titles and a list of unresolved links. Rebuild the index after imports and sync.
2. Add favorites and an optional split Markdown preview. Persist these preferences locally. Check narrow windows and large documents.
3. Extend the Markdown serializer with a versioned library manifest, collision-safe filenames and ID mapping. Preview imports and duplicates before any writes. Preserve links and tags on restore and make inclusion of trash explicit.

**Release when** a library with duplicate titles, non-Latin filenames, renamed notes and nested tags round-trips into an empty profile, and backlinks work with Atlas disconnected.

**Release checks**

- [x] Upgrade synthetic 1.8.0 and 1.6.3 libraries twice, stop the upgrade with hard kills, reopen them in the older build and restore a backup. `backend/scripts/rehearse-upgrade.ts` repeats this against a built copy of the older version.
- [x] Export the linked fixture library, restore it into an empty store and compare notes, links and backlinks without Atlas.
- [x] Sync links, a restored library and a note at the size limit between separate stores and a fresh one through Atlas Local.
- [x] Click the real macOS menus and file panels, including cancelled panels, refused folders and interrupted writes, in a test build.
- [x] Compare typing and saving with 1.8.0. See [measurements](#190-measurements).
- [x] In a packaged build, export and import libraries and single notes by hand, and replace an existing archive.
- [x] Bump the version and verify both workflows on the release commit.

**Known limits**

- A note that needs too much memory to parse isn't indexed. The Links panel says so, and **Create and link** isn't available there.
- **Create and link** can take several seconds in a very large note.
- Preview can take minutes on a note with hundreds of thousands of paragraphs while an accessibility app is reading the window. See [the save walkthrough](save-note.md).
- The first connection of a restored library to a new or different Atlas database, and 1.8.0 running beside 1.9.0 on one store, weren't rehearsed.

### 1.9.0 measurements

Measured in December 2026 on one Apple silicon Mac with synthetic notes. Treat them as a comparison, not a promise.

| Time from key press to paint, median (95th percentile) | 1.8.0 | 1.9.0 |
| --- | --- | --- |
| 10 KB note | 14.1 ms (22.1) | 14.4 ms (21.9) |
| 100 KB note | 13.2 ms (20.4) | 13.8 ms (20.7) |
| 4.5 MB note | 10.3 ms (20.8) | 11.3 ms (29.2) |
| 100 KB note in Split | n/a | 15.1 ms (22.6) |

A single edit reached **Saved locally** in about 420 ms at 10 KB and 100 KB in both versions, including the 400 ms autosave delay. At 4.5 MB it took 566 ms in 1.8.0 and 572 ms in 1.9.0. Run `node frontend/scripts/benchmark-editor.mjs <1.8.0 folder> .` to repeat this in headless Chromium.

- **Links:** indexing 2,000 notes took 0.85 s and 6,000 notes about 9 s, including the upgrade. Reindexing one note took 0.5 ms and reading 200 of 500 backlink sources 1 ms (`backend/scripts/benchmark-links.ts`).
- **Archives:** with about 248 MB of notes, the desktop app and Express together peaked at 4.3 GB of memory during export. During import the webview used up to 2.0 GB and Express 1.3 GB. These figures leave out the parser processes Express starts, which the script didn't count until later. The commit took about 12 s and blocked other requests for up to 6.6 s (`frontend/tests/desktop/memory.mjs`, which opens file panels). Use a Mac with more than 8 GB of memory for libraries near the limit.

## 1.9.1 Outdated embeddings and startup errors

1. Remove a note's embedding in the same guarded write that pushes a changed title, body or tags. Keep it when that text is unchanged, so a device without a provider key can't erase valid embeddings.
2. Report a port that's already in use and exit. Start link indexing and sync only once the backend is listening.

**Release checks**

- [x] Reproduce both bugs with tests that fail on 1.9.0.
- [x] Bump the version and verify both workflows on the release commit.

**Known limits**

- Devices with a provider key don't embed notes that arrive from Atlas without an embedding. A note edited on a device without a key stays out of semantic search until its text changes or it is restored from Trash on a device with one, or `pnpm reembed` runs.
- Existing outdated embeddings aren't repaired automatically. `pnpm reembed` replaces them.

**Upgrade and rollback.** Follow the [1.9.1 upgrade instructions](../CHANGELOG.md#upgrading-from-190). The SQLite schema and Atlas indexes are unchanged, so 1.9.0 can open the same store.

## 1.10.0 Calmer interface and standalone Mac build

1. Combine the header and note toolbar, and cut repeated text, counts and icons. Give the interface one set of colors, sizes and controls, checked by `frontend/tests/design-tokens.test.mjs`.
2. Turn the link dialog into one list and give the import review one choice for each kind of note. Keep the rules for duplicate titles, missing targets and changed notes.
3. Build a macOS app that runs its own backend and copies an existing library on first launch. This is the first part of 2.0.0.

**Release checks**

- [x] Compare the main screens before and after in both themes and in narrow windows.
- [x] Launch the signed standalone app in the desktop tests. Copy a library, restart the backend after a crash and stop it on quit.
- [x] Bump the version and verify both workflows on the release commit.

**Known limits**

- This is a source release. The standalone app runs only on Apple silicon, and there is no download.
- The known limits of 1.9.0 and 1.9.1 still apply.

**Upgrade and rollback.** Follow the [1.10.0 upgrade instructions](../CHANGELOG.md#upgrading-from-191). Node.js 22.24 or newer is required. The SQLite schema and Atlas indexes are unchanged, so 1.9.1 can open the same store.

## 2.0.0 Standalone desktop installation

1. Package the Express runtime as a managed Tauri sidecar. Keep browser development working. Define startup readiness, loopback access, shutdown, port collisions and restart behavior. *Done for Apple silicon Macs with `pnpm build:standalone`. `pnpm build:app` is unchanged.*
2. Move installed data into the platform app-data directory. Offer a verified import of an existing SQLite library and preserve the original until verification succeeds. Keep secrets outside the bundle. *Done for the standalone app, which copies the library on first launch.*
3. Build and test installation, upgrade, offline startup and uninstall on macOS, Windows and Linux. Document signing requirements and recovery for each supported platform.

**Release when** a clean machine without Node, Rust or a running development server can install, edit, restart offline and recover a library. Require an upgrade and rollback rehearsal on each advertised platform.
