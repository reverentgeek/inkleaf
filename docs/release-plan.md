# Inkleaf implementation and release plan

Inkleaf remains a single-user Markdown notebook. SQLite owns local notes. The desktop webview uses the same Express API as the browser. One search endpoint handles hybrid, text and offline queries.

| Version | Status | User outcome | Depends on |
| --- | --- | --- | --- |
| [1.6.3](#163-reliable-edits-and-sync) | Release candidate | Recover interrupted edits and trust local save status | 1.6.2 |
| [1.7.0](#170-revision-history) | Planned | Compare and recover previous versions | Reliable version checks in 1.6.3 |
| [1.8.0](#180-explain-search-results) | Planned | Understand why a note ranked and filter results | Consistent retrieval filters in 1.6.3 |
| [1.9.0](#190-linked-notes-and-library-export) | Planned | Connect notes and move a library safely | History and stable note IDs |
| [2.0.0](#200-standalone-desktop-installation) | Planned | Install and run without starting a development server | Tested backup and restore |

Only 1.6.3 is in this implementation. Later versions describe the proposed order of work. Dates depend on passing the checks below.

## 1.6.3 Reliable edits and sync

1. **Protect local writes.** Validate note input, tolerate legacy tag data and compare the editor's base timestamp in the SQLite update. Advance the timestamp even for two writes in the same millisecond. Return HTTP 409 on a stale write. Keep partial updates compatible with older clients.
2. **Make drafts recoverable.** Capture title, tags and Markdown together. Journal a draft per note in webview storage, serialize writes per ID and show the local result independently of cloud sync. Expose Retry for failed or interrupted writes and Save as copy for conflicting edits. Preview and export use the current draft.
3. **Reconcile devices.** Protect remote writes with the observed version. Sync complete trash records, repair marker-only records when a local copy exists and remove clean trash after a remote purge. Compare remote ID and timestamp pairs with SQLite, then fetch only new or updated bodies. Guard the final SQL write against a concurrent local edit.
4. **Protect semantic search.** Write vectors only for the matching note version. Precompute and validate replacement embeddings before dropping an incompatible index. Stop on failures and retain pending work. Respect the configured database in all maintenance scripts.
5. **Make search predictable.** Cancel both requests on query changes, enable keyboard result selection and match literal hierarchical tags in SQLite and each Atlas retriever. Keep the standalone highlight aggregation, 40 candidates per retriever and 20 final results.
6. **Prevent regressions.** Run API, sync, maintenance and browser tests along with TypeScript and Rust checks. Review each change against the failure it addresses. See the [release notes](../CHANGELOG.md) and [save walkthrough](save-note.md).

### Verification before publishing

Run `pnpm test:release` on macOS for the complete rehearsal. It creates temporary Atlas databases on the configured cluster. See [test setup and isolation](../CONTRIBUTING.md#atlas-integration-tests). Push and PR checks cover the offline and native suites plus a disposable Atlas Local instance. Run the hosted Atlas checks locally on an approved network before publishing.

- [x] Install from the frozen lockfile, build both workspaces and check the locked Rust build. Verify all six version fields, backend behavior and browser regressions.
- [x] Launch Tauri, switch notes before autosave, stop Express and verify draft preview and export. Force the app to quit, reopen the same profile and retry the recovered draft. Verify SQLite content. The test supplies the file destination and exercises the native write.
- [x] Sync two temporary SQLite stores with a fresh Atlas database. Verify late and competing edits, offline creation followed by trash, restore, purge and reconciliation from a fresh third store.
- [x] Verify live Atlas text and hybrid results for a literal parent tag, vector-only hits, highlights, trash exclusion and SQLite fallback. Simulate an embedding provider interruption, verify the original vectors and index survive, then retry the dimension change with synthetic vectors.
- [ ] Review the candidate diff and release notes, then tag and publish only after the native and live checks pass.

**Upgrade and rollback.** Stop the backend and back up the SQLite store, including any WAL files, before switching builds. This patch replaces the FTS update trigger without changing note columns. No seed or re-embedding is needed for a routine upgrade. Resolve or export recovered drafts before a downgrade because older builds ignore them. Keep Atlas sync stopped during any restore until the remote identity and pending local rows have been checked. A rollback cannot undo a remote purge.

## 1.7.0 Revision history

1. Add an additive SQLite migration for local revisions keyed by note ID and version. Capture a snapshot in the same transaction as a meaningful replacement, including an incoming sync change. Coalesce repeated autosaves and cap retained versions per note.
2. Add a history panel with timestamp, source and a Markdown comparison. Restore as a new note by default. Route an explicit replacement through the same version check as editing.
3. Keep revisions out of search, sync and embedding jobs. Remove them on permanent deletion. Document retention, disk usage and the difference between pending drafts and saved history.

**Release when** a pre-upgrade library migrates twice without duplication, recovery works offline, conflicting restores preserve both texts, and purging a note also removes its history.

## 1.8.0 Explain search results

1. Extend the common search result with optional explanation data. Reuse positive pipeline ranks and configured weights to show each contribution to reciprocal rank fusion. Preserve existing badges and server-side fallback.
2. Add an expandable explanation, a compact fallback reason and filters for tag and modification date. Save named queries locally. Keep provider keys, connection details and raw errors out of diagnostics.
3. Add fixed demo queries and expected properties for keyword-only, vector-only and overlapping results. Compare response size and latency against 1.6.3.

**Release when** rank contributions match the fused score within rounding tolerance, the keyboard can reach explanations, and text-only and offline results remain usable without vector metadata.

## 1.9.0 Linked notes and library export

1. Parse wiki links outside code spans and fences. Index outgoing and incoming links locally by stable ID. Offer a picker for duplicate titles and a list of unresolved links. Rebuild the index after imports and sync.
2. Add favorites and an optional split Markdown preview. Persist these preferences locally. Check narrow windows and large documents.
3. Extend the Markdown serializer with a versioned library manifest, collision-safe filenames and ID mapping. Preview imports and duplicates before any writes. Preserve links and tags on restore and make inclusion of trash explicit.

**Release when** a library with duplicate titles, non-Latin filenames, renamed notes and nested tags round-trips into an empty profile, and backlinks work with Atlas disconnected.

## 2.0.0 Standalone desktop installation

1. Package the Express runtime as a managed Tauri sidecar. Keep browser development working. Define startup readiness, loopback access, shutdown, port collisions and restart behavior.
2. Move installed data into the platform app-data directory. Offer a verified import of an existing SQLite library and preserve the original until verification succeeds. Keep secrets outside the bundle.
3. Build and test installation, upgrade, offline startup and uninstall on macOS, Windows and Linux. Document signing requirements and recovery for each supported platform.

**Release when** a clean machine without Node, Rust or a running development server can install, edit, restart offline and recover a library. Require an upgrade and rollback rehearsal on each advertised platform.
