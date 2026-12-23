# Inkleaf 1.9.0 implementation plan

**Status** — Implemented and in rehearsal. See the [release checks](release-plan.md#190-linked-notes-and-library-export) for what remains. Based on [1.8.0](https://github.com/reverentgeek/inkleaf/releases/tag/v1.8.0). The review decisions below set the baseline for A and D. The remaining API and archive details are proposals to validate during implementation.

A user should be able to link two notes offline, rename the destination on a second device, follow the original link after sync, then export both notes and follow the same link in a fresh library. Use that journey as the release test.

## Review decisions for A and D

These choices settle the design questions. The implementation still needs to pass the corresponding checks.

### A. Link semantics

1. **Keep the raw ID in archive v1.** Serialize a confirmed link as `[Orchard](inkleaf:note/507f1f77bcf86cd799439011)`. Use the full 24-hex ID. Show the authored label in preview and reveal the destination when editing the source. A manual edit, explicit bind, repair or import remap may change a target. A rename or formatting pass must preserve it.
2. **Formatting must preserve links.** Treat Prettier decoding a destination ending in `&#49;` into a valid ID as a bug. Only literal valid source destinations bind. Compare ordered occurrences before applying formatted output, including kind, label, target and repetitions, ignoring offsets. If they differ, leave the editor unchanged and explain why formatting was skipped. Replace the malformed-link exception in the formatter fixture with a regression check against the editor’s actual formatting path. Test a second format and verify no new backlink or save.
3. **Brackets win over automatic links.** Treat `[[www.example.com]]` and `[[bob@example.com]]` as unbound titles. Preview, Split and editor modifier-click must respect the same source ranges. Suppress external navigation inside those ranges and offer the note picker. Plain URLs and email addresses outside brackets retain normal behavior. A URL that starts before the brackets retains its entire path. Check real rendered actions in C alongside parser fixtures in A.

B, C, E and F can plan against these semantics. Keep the implementation dependencies below. Verify the formatter guard before merging A. Require preview parity in C before the release rehearsal.

### D. Workspace behavior

4. **Allow invisible remote purge IDs for 1.9.0.** Show and count only active favorites. A trashed note regains its star on restore. Remove IDs for confirmed local purges. A remotely purged ID can remain in profile storage if the client lacks reliable per-ID confirmation. Never infer a purge from a missing list entry. Defer persistent cleanup until sync can identify confirmed removals reliably.
5. **Keep Split keyboard-accessible without a new shortcut.** Provide a focusable Split button, visible focus, selected state and Enter or Space activation. Keep the existing Edit and Preview shortcuts. Verify keyboard access when the window is narrow.
6. **Give Split priority over the right panel.** Keep at least 300 CSS pixels per pane. When Split is selected, collapse Related notes or Links into a drawer before falling back to the editor. Measure the space after the left sidebar and before the optional right panel to avoid a resize loop. With a 272 px sidebar and 256 px right panel, expect Split at roughly 872 px and both panels at roughly 1,128 px, allowing for borders and dividers. Keep the preferred mode, explain any fallback and restore the layout on resize. Test both resize directions, including 1,023 to 1,024 px, plus sidebar toggles and keyboard focus.

## Delivery order

| Milestone | Deliverable | Depends on | Exit condition |
| --- | --- | --- | --- |
| [A](#a-decide-how-links-survive-a-rename) | Link syntax and shared parser | 1.8.0 | Identical source ranges and targets in Node and the webview |
| [B](#b-build-an-offline-link-index) | SQLite link index and read API | [A](#a-decide-how-links-survive-a-rename) | Backlinks survive edits, restores, sync, restarts and rebuilds |
| [C](#c-make-links-usable-in-the-editor) | Editor, navigation and link repair | A, B | Keyboard users can select, follow, create and repair links offline |
| [D](#d-favorites-and-split-preview) | Favorites and split preview | 1.8.0, then integrate with C | View changes preserve draft, cursor, undo and Find |
| [E](#e-export-a-portable-markdown-library) | Versioned Markdown library export | [A](#a-decide-how-links-survive-a-rename) | Browser and Tauri produce equivalent, validated archives |
| [F](#f-preview-and-restore-safely) | Preview, import and recovery | A, B, E | An import either commits completely or leaves the library unchanged |
| [G](#g-verification-and-publication) | Release rehearsal | A–F | The end-to-end journey passes on a clean profile and an upgraded one |

Build A first. After its fixtures pass, B, D and E can proceed independently. Merge C before finalizing the UI in D. Review the actual archive and ID mapping before implementing F. Each milestone should land with its tests. Keep the six app versions at 1.8.0 until release preparation.

## First pull request

Start with a small fixture containing two notes titled **Orchard**, a third note linking to the second by ID and a code block containing the same syntax. Implement the shared parser, serializer and cross-runtime fixtures. Demonstrate that a rename, formatting pass and ID remap preserve the correct edge and leave the code block byte-for-byte intact. Review the visible Markdown before starting the database migration.

## A. Decide how links survive a rename

**Link behavior.** Type `[[Orchard]]` to find a note. Choosing a specific match inserts a standard Markdown link such as `[Orchard](inkleaf:note/507f1f77bcf86cd799439011)`. The editor can display a compact label and reveal the source when editing. Preview displays the authored label and exposes the current destination title on focus or hover.

| Source | Interpretation |
| --- | --- |
| `[[Orchard]]` | Unbound title reference. Offer matches, creation or dismissal. A unique title can be confirmed in one action. |
| `[Orchard](inkleaf:note/507f1f77bcf86cd799439011)` | Bound to that exact note. A rename leaves the ID and authored label intact. |
| Bound ID absent from the library | Show an unavailable target and offer repair. A later sync can bring it back. Never substitute a same-title note. |
| Escaped syntax, inline code, fenced or indented code, existing external links, images and raw HTML | Treat as literal content. Keep normal Markdown and external link handling intact. |

- Add a small shared TypeScript workspace, proposed `packages/note-links`, to [pnpm-workspace.yaml](../pnpm-workspace.yaml). Configure exports and build order for the backend's NodeNext output, browser build, tests and Tauri dev command. Prove a clean frozen install and direct workspace builds before adding consumers.
- Use a Markdown-aware tokenizer compatible with the current GFM preview. Return ordered occurrences with exact UTF-16 start and end offsets, label, kind and optional target ID. Use one parser and serializer for indexing, editor edits, rendering and import rewrites. Validate 24-hex ObjectIds, escape Markdown labels, and leave malformed tokens readable. Replace validated ranges from right to left.
- For suggestions, trim and normalize titles to NFC, then use deterministic case-insensitive matching. Keep the original title for display. Treat collisions as ambiguous. Store no binding until the author chooses a note. Opening, formatting, syncing or importing a note must never silently bind plain text.
- Carry confirmed IDs inside the existing Markdown field. This makes them part of normal draft recovery, revision snapshots and Atlas note sync. Backlinks are derived on each device. No second Atlas collection, relationship sync worker or Atlas index upgrade is planned.
- **Review gate.** Try the syntax in CodeMirror, the Markdown formatter, preview, saved history and an external Markdown reader. Include duplicate titles, emoji before a link, literal brackets, GFM tables, CRLF, repeated references and mixed scripts. Confirm that undo restores the typed text in one step. Verify the agreed full-ID format before freezing archive format v1.

## B. Build an offline link index

Start in [sqlite.ts](../backend/src/db/sqlite.ts), [notes.service.ts](../backend/src/services/notes.service.ts) and [sync.service.ts](../backend/src/services/sync.service.ts). Add `links.service.ts` and additive, idempotent tables. Start and stop the queue with the backend in [index.ts](../backend/src/index.ts), independently of the Atlas connection.

| Proposed storage | Purpose |
| --- | --- |
| `note_links(source_id, ordinal, target_id, label, start_offset, end_offset)` | One row per occurrence. Primary key on source and ordinal. Index target and source for backlinks. Null target means unbound. |
| `link_index_state(source_id, indexed_version, parser_version, pending)` | Track work even for notes with zero links. Recover interrupted work and invalidate older parser versions. |

Only the source references `notes(id) ON DELETE CASCADE`. A destination may be missing, trashed, purged or still downloading. Joining current notes at read time supplies the latest title and visibility without editing every referring note.

1. Mark affected sources pending in the same SQLite transaction as inserts and actual Markdown changes. SQLite triggers can cover CRUD, revision replacement, restore-as-copy, imports and direct sync writes. Ignore flag-only updates. On migration, enqueue existing rows once, including trashed notes. Never bump note timestamps, create revisions or request embeddings for index maintenance.
2. Drain the queue in bounded batches outside the save path. Parse a captured body, then atomically replace its occurrences and clear the pending flag only if the source version still matches. A concurrent write must leave newer work queued. Recheck a pending source after a timestamp-only sync bump. Skip stale results while pending and expose progress. Give failed rows a retry delay so a malformed document cannot starve the queue. A parse failure must leave the note readable and retryable.
3. Rebuild after a parser upgrade or explicit repair. A completed rebuild and incremental maintenance must yield identical rows. On startup, catch missing state and interrupted work. Verify the triggers still capture edits made by an older app sharing the database. A target rename, trash or restore needs a fresh join, without a library-wide reparse. Hide outgoing links from trashed sources, exclude them from backlinks, and suppress pending purges. Restoring a target reconnects existing references. Purging a target leaves a repairable missing ID.
4. Add `GET /api/notes/:id/links` for outgoing occurrences, grouped backlinks with counts, and indexing status. Return IDs, titles and small context snippets. Add a paged `GET /api/links/unresolved` for unbound and unavailable references grouped by source. Include source version and occurrence position for safe edits. Validate IDs, pagination and state. Keep ordinary search on `GET /api/search`.
5. Invalidate open panels after an acknowledged save, import, restore, deletion or sync revision. While the index is pending, refresh on completion or bounded polling. Cancel stale requests on note switch. Use the draft parser for immediate outgoing links and label backlinks as based on saved notes. Never publish draft content into SQLite before save.

**Acceptance.** Replay the same fixture through local writes, remote pull, an interrupted backfill and an empty-device sync. Compare edge sets, including cycles, self-links, repeated links and a target arriving after its source. Assert unchanged save and sync behavior with indexing deliberately delayed or failing.

## C. Make links usable in the editor

- Extend [MarkdownEditor.tsx](../frontend/src/components/editor/MarkdownEditor.tsx) with an inline picker after `[[`. Use active local titles from the existing note store, independent of sidebar filters and provider availability. Show a distinguishing excerpt, tags and modification date for duplicate titles. Support arrow keys, Enter and Escape, standard focus behavior and pointer selection. Respect composition input and the existing editor search panel.
- Insert a binding with one CodeMirror transaction. Recheck note ID, occurrence text and range before applying an asynchronous choice. Let [saveNote.ts](../frontend/src/lib/saveNote.ts) handle normal autosave and conflict recovery. Never replace the whole document to insert a link.
- In [MarkdownPreview.tsx](../frontend/src/components/editor/MarkdownPreview.tsx), recognize internal destinations in the Markdown tree before URL sanitization. Render an accessible in-app action. Never pass internal or malformed Inkleaf URLs to `open_external` or `window.open`. Keep external URL handling separate. In the editor, extend the existing modifier-click behavior and provide an equivalent keyboard action through the links panel.
- Add a **Links** panel alongside **Related notes** in [Layout.tsx](../frontend/src/components/layout/Layout.tsx). Provide a drawer on narrow windows. Show outgoing links, backlinks with occurrence counts and **Needs attention**. Keep this usable when Atlas is offline. Following a link uses the existing note-selection and draft overlay paths. Focusing a source occurrence must revalidate its version and locate the link again if offsets changed.
- Offer **Choose existing**, **Create and link** and **Leave unresolved**. Recheck possible duplicates before creation. For creation, flush the source and stop on any remaining draft. Have `POST /api/notes/:id/links/create` accept the operation ID, `expectedUpdatedAt`, token range, expected literal and title. In a guarded SQLite transaction, verify the source version and token, allocate the new ID, insert the destination and replace the token through the same revision and dirty-flag logic as a normal edit. Roll back both on conflict. Return the saved source and destination, update Zustand atomically and preserve any edit typed during the request. Persist a receipt keyed by operation ID in the same transaction. Retrying the same request returns the committed IDs. Reject a different payload under the same key.
- On repair, offer the current destination title as an optional label update. Require explicit selection to redirect a missing ID. Keep Trash and revision previews read-only.

**Acceptance.** Create a link offline, rename its target on another device and confirm the original action still opens the right note. Test duplicate titles, cancellation, failed saves, concurrent source edits, lost replies, revision restore, trash, undo and permanent deletion. Verify no background edits occur when resolving suggestions.

### Review the search impact

Both [embedding preparation](../backend/src/services/embeddings.ts) and SQLite FTS currently consume Markdown. Compare keyword results, displayed snippets and embedding input for linked and unlinked versions of the same note using synthetic data. Keep authored labels readable. Avoid sending generated ID strings to the provider by projecting internal links to their labels in the shared embedding preparation path, including the re-embedding script. Leave code examples intact. Test the existing 1.8.0 ranking, fallback and date filter fixtures again. A rename or index rebuild must trigger zero extra provider calls.

## D. Favorites and split preview

| Work | Implementation and acceptance |
| --- | --- |
| Favorites | Add a star action in the note header and list. Add a Favorites section to [Sidebar.tsx](../frontend/src/components/layout/Sidebar.tsx) using stable IDs, consistent tag filters and the current sort order. Hide trashed favorites and restore their star on undo. Remove confirmed local purges. Tolerate hidden remote purge IDs as described in the review decisions. |
| Preferences | Persist favorite IDs and preferred view mode in versioned, profile-local storage. Validate reads and tolerate corrupt, unavailable or full storage. Keep the session usable and warn on failed persistence. Do not mark notes dirty or trigger embeddings. |
| Split view | Extend `viewMode` in [appStore.ts](../frontend/src/stores/appStore.ts) to include `split`. Keep one CodeMirror instance mounted for the active note through mode and width changes. Hide inactive panes from keyboard navigation. Feed the latest draft to a deferred preview and measure typing latency on a large note. |
| Small windows | Move the right panel to a drawer first. Collapse Split to one usable pane only when both panes still cannot fit. Restore the preferred layout on resize. Preserve existing Edit and Preview shortcuts, formatting, selection, scroll, Find and undo. Keep Trash read-only. |

Test favorites after restart, failed persistence, rename, tag filtering, local and remote trash, restore and purge. Exercise Split alongside the links panel in light and dark themes. Record typing and rendering timings for a near-limit note against 1.8.0 on the same machine.

## E. Export a portable Markdown library

Keep the existing single-file workflow in [useImportExport.ts](../frontend/src/hooks/useImportExport.ts). Its [serializer](../frontend/src/lib/markdownFile.ts) normalizes leading and trailing whitespace and derives ASCII filenames. A library archive needs exact body preservation and independent identity.

**Proposed format v1.** One ZIP containing `manifest.json` and UTF-8 Markdown bodies under `notes/`. Store metadata once in the manifest. The example shows one active note.

```json
{
  "format": "inkleaf-library",
  "version": 1,
  "exportedAt": "2026-12-21T12:00:00.000Z",
  "includesTrash": false,
  "notes": [
    {
      "id": "507f1f77bcf86cd799439011",
      "path": "notes/果樹園--507f1f77bcf86cd799439011.md",
      "title": "果樹園",
      "tags": ["garden/spring"],
      "notebookId": "default",
      "createdAt": "2026-04-01T00:00:00.000Z",
      "updatedAt": "2026-04-02T00:00:00.000Z",
      "deletedAt": null
    }
  ]
}
```

1. Add **Export library** and **Import library** actions to the app and native File menu without changing single-note commands. Default to active notes. Show the count and require opt-in for recoverable Trash. Exclude pending purges, revision history, drafts, embeddings, credentials, sync metadata, saved searches and UI preferences. Explain that this export covers current note content and is insufficient for a full device backup.
2. Flush pending saves with `flushNote` and recheck drafts. If any remain, list affected notes and let the user cancel or explicitly export only saved versions. Take one consistent SQLite read snapshot of the saved library. Include unsynced local saves. Disclose whether Atlas is offline or sync is pending. Keep the existing single-note export of the active draft available.
3. Use a bounded, read-only export job on Express to materialize a consistent snapshot, then release the SQLite transaction before file I/O or user interaction. Read batches by snapshot ID. Expire jobs and remove temporary data on completion, cancellation or restart. Keep the file dialog, destination and archive handling in the frontend.
4. Preserve Unicode in a length-bounded filename stem, remove separators and reserved characters, handle reserved device names and append the full source ID. Check normalized and case-folded path uniqueness. Treat manifest IDs as authoritative. Round-trip empty titles, leading blank lines, CRLF, frontmatter-like bodies and missing final newlines.
5. Extend [fileIO.ts](../frontend/src/lib/fileIO.ts) for browser upload and Blob download plus native binary read/write. The [current capability](../frontend/src-tauri/capabilities/default.json) grants text access only. Scope new permissions to selected files within the existing home-directory boundary. Use a temporary file and final rename where supported. Surface cancellation, permission failures and incomplete writes accurately.
6. Before selecting a ZIP dependency, prove browser and WKWebView support, bounded memory use, cancellation and progress. Measure compressed and expanded sizes, peak memory and elapsed time. Set documented limits from the rehearsal and fail visibly before producing partial output.

**Acceptance.** Unzip browser and native outputs and compare manifests and body bytes, allowing different export times. Export concurrently with a sync edit and confirm every note belongs to the same snapshot. Inspect archive entries for excluded data.

### Proposed library API

Mount these routes under `/api/library`. Keep filesystem paths, ZIP handling and user consent in the frontend. Express owns the saved snapshot, validation and atomic SQLite commit.

| Request | Result and invariant |
| --- | --- |
| `POST /exports`, `GET /exports/:id?cursor=…`, `DELETE /exports/:id` | Create a snapshot with an explicit Trash policy, page through it once and release it. Expiration requires restarting the export. |
| `POST /imports/preview` | Compare a bounded batch of IDs, fingerprints and titles with local records. Return conflicts and observed versions. No writes. |
| `POST /imports`, `PUT /imports/:id/batches/:number` | After confirmation, open a job with a client-generated operation ID. Repeated identical batches are idempotent. Conflicting repeats return 409. |
| `POST /imports/:id/commit`, `GET /imports/:id` | Verify completeness, apply the agreed map and return counts, warnings and the receipt. Distinguish an incomplete upload from a completed commit after a lost reply. |
| `DELETE /imports/:id` | Cancel uncommitted work only. Never remove imported notes as a side effect of cleanup. |

Reject expired jobs, missing batches and limit violations before publishing any rows. Validate the same contract on both sides. Do not log bodies, full local paths or archive contents.

## F. Preview and restore safely

The default import is additive. Existing notes are never overwritten or permanently deleted. Allocate fresh ObjectIds for newly imported notes, even on an empty device that might later join an existing Atlas database. Preserve relationships through an explicit ID map. A restore that preserves original database IDs for disaster recovery is outside this release.

### Before confirmation

- Inspect ZIP entries without extracting arbitrary paths. Reject traversal, absolute paths, symlinks, duplicate normalized paths, malformed UTF-8, unsupported versions, duplicate IDs, missing or unlisted files, impossible timestamps and invalid trash markers. Limit entry count, expanded bytes, per-note request size and compression ratio while reading. Display specific failures without logging note content.
- Show counts for active notes, Trash, exact duplicates, same-title notes with different content, missing destinations and invalid entries. Let users exclude Trash even when present. Preview makes no note, revision, FTS, sync or provider changes. Provide a clear cancel action.
- Detect exact repeats using source ID plus a recorded import fingerprint and unchanged destination version. Compute the fingerprint over the original body and canonical metadata. Also compare same-ID notes already present from sync. Offer reuse only after verifying content, outgoing mappings and trash state. If a target is copied, flag any reused source that would still point to the old target. Treat title similarity alone as a warning. Offer **Reuse unchanged**, **Import as copy** and **Skip** where applicable. Require a choice for divergent duplicates. Show which links will remain unresolved. Never silently connect an imported link to an unrelated local note.
- Show that imported notes will sync to the configured database and may trigger paid embedding requests. Give users a chance to cancel before the first write.

### After confirmation

1. Add a dedicated library service and routes in [app.ts](../backend/src/app.ts). Use a job ID and bounded, retryable uploads to isolated staging tables. Respect the existing 5 MB JSON limit, including encoding overhead. Reject an oversized note during preview. Validate all fields again on the server and never accept caller-supplied dirty flags, embedding data or filesystem paths.
2. Build the complete map before rewriting any Markdown. Map explicitly reused destinations to their existing IDs. Map new notes to fresh IDs. Assign each omitted or missing target a fresh placeholder ID without inserting a note. All references to that target share the placeholder and remain repairable. This prevents an unrelated local ID from capturing a link. Rewrite only parsed internal destinations, preserving labels, code samples and external URLs. Support cycles, self-links and references to notes later in the archive.
3. Revalidate duplicate decisions, destination versions, job contents and mapped bodies before committing. On stale preview, return HTTP 409 and refresh the affected choices. In one SQLite transaction, insert accepted notes and the import receipt, preserving title, body, tags, notebook, creation time and trash state. Keep original modification time as archive provenance and use a local write version for new rows. Set `dirty=1` and `purge_pending=0`, queue link indexing and follow the existing embedding rules for new bodies. Preserve pending embedding work on imported Trash so it can run after restore. Until then, those notes must stay out of search and provider calls.
4. Commit before calling `requestSync()` once. Persist source fingerprints, the ID map and applied destination versions locally. Retain only the metadata needed to identify repeats, with no second copy of note bodies. Use the receipt to recover the same result if the response is lost. Never retry by blindly creating copies. Refresh notes, Trash and link state without clearing existing drafts. On failure, roll back all visible writes and clean up expired staging data. Test a backend restart before and after commit.
5. Benchmark the final transaction with a representative large library because synchronous SQLite work can block Express. Keep parsing, decompression and rewriting outside the write lock. Bound the supported archive size based on measurements and surface limits during preview. Never silently split a promised atomic restore into partial commits.

**Acceptance.** Export two linked notes, import them into an empty profile, then import the same archive again. The second preview offers reuse without duplication. Repeat with a conflicting destination edit, an omitted trashed target, a cyclic pair, a rejected file, an interrupted upload and a lost commit acknowledgement. Verify zero new notes on cancellation or rollback and no duplicate embeddings on receipt replay.

## G. Verification and publication

Use a fixed synthetic library with duplicate titles, accented and non-Latin names, nested tags, aliases, cycles, self-links, renamed targets, one unbound title, one missing ID, one trashed target and links inside code. Compare the recovered library by the ID map and parsed edges, allowing only the documented ID and timestamp changes.

| Suite | Required evidence |
| --- | --- |
| Parser and backend | Shared fixtures run in both environments. Test migration twice on a copy of a 1.8.0 fixture, interrupted rebuild, stale source guards, import rollback and replay. Check FTS, revision counts and embedding flags. |
| Chromium | Keyboard picker, repair and cancellation, unsaved navigation, quota failures, editor state through Split, import preview with zero writes and browser round-trip. Keep all 1.8.0 search and save regressions green. |
| Atlas Local | Sync two independent SQLite stores and a fresh third store. Edit offline, rename across devices, resolve competing saves, trash, restore and purge. Verify derived backlinks converge without rewriting sources. Sync a restored library using synthetic vectors. |
| Tauri on macOS | Verify File menu events, binary dialog paths, permissions, cancelled writes, export and restore in a temporary profile. Repeat the existing native draft recovery test. |
| Performance | Record initial backfill time, one-note reindex time, backlink query latency, Split typing latency, archive memory and maximum commit duration. Compare 1.8.0 save and typing results on the same fixtures and hardware. Document the chosen size limits. |

### Release sequence

- [x] Record syntax and archive decisions with fixtures. Review each milestone for data loss, accessibility, cross-device consistency and rollback.
- [ ] From the repository root, run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm test` and `(cd frontend/src-tauri && cargo check --locked)`. Run `pnpm test:release` on macOS with Docker or verify its Atlas Local, browser, backend and native suites on the exact release commit in CI. Keep hosted databases and provider credentials out of tests.
- [x] Upgrade a disposable 1.8.0 library twice, sync to a clean profile, export, restore and compare. Rehearse reopening with 1.8.0. Check that a later 1.9.0 restart detects edits made by the older build and repairs the index.
- [x] Update README, the save walkthrough, project structure, AGENTS.md, changelog, release plan and archive format guide. Document fresh IDs, omitted history, local preferences and how to recover an interrupted import.
- [ ] Bump all [six version locations](../AGENTS.md#versioning) together and regenerate Cargo.lock with `cargo update -p inkleaf`. Verify both workflows on the release commit before tagging `v1.9.0` and publishing a source release.

**Rollback.** Stop both processes and back up SQLite with its WAL files before upgrading. Keep the migration additive. An older build must retain Markdown text and ignore derived tables. Verify that opening an internal link in 1.8.0 cannot launch an unintended external handler. If it can, change the stored syntax before shipping. Downgrading the app leaves imported and synced notes in place. Never restore an old local database against a live remote without reconciling changes first.

**Deferred.** Graph visualization, synced favorites, note transclusion, automatic bulk relinking, complete history backup, destructive library replacement and standalone desktop packaging each need separate design and release checks. The [2.0.0 plan](release-plan.md#200-standalone-desktop-installation) covers packaging.
