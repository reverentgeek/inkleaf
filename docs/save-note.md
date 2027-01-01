# How Inkleaf saves a note

The editor can keep working without Atlas. It needs the local Express server to commit edits to SQLite. The local save message and cloud icon answer different questions.

```text
CodeMirror, title or tags
  → Zustand draft + recovery copy in localStorage
  → per-note save queue (400 ms debounce)
  → PUT /api/notes/:id with expectedUpdatedAt
  → SQLite commit of the note and any prior version → Saved locally
  → background sync → Atlas document → version-checked embedding
```

## While you type

[MarkdownEditor](../frontend/src/components/editor/MarkdownEditor.tsx) reports changes immediately. CodeMirror owns the live document. A save acknowledgement with identical text leaves the cursor, undo history and Find panel intact. [The save queue](../frontend/src/lib/saveNote.ts) merges them into the current note. Preview and export see that draft before the request starts. Each ID has its own timer and chain of writes. Switching notes leaves the original queue intact. Moving a note to Trash waits for its pending save.

[Draft storage](../frontend/src/lib/drafts.ts) keeps a recovery copy per note in the current webview profile. Only the latest draft is retained. A storage quota error warns the user and leaves the SQLite save running. A newly created note remains selected even if the browser cannot remember that selection.

## When SQLite acknowledges the edit

[The notes route](../backend/src/routes/notes.ts) validates the request. [The service](../backend/src/services/notes.service.ts) updates the row only if it is active and still has the expected timestamp. The same SQL statement advances the version, sets the dirty flag and queues an embedding for content changes. SQLite triggers update FTS when indexed text changes. After a markdown change, FTS ignores the note's link-projected search text, built from the previous body, until the link indexer replaces it (see [note links in search](hybrid-search.md#note-links-in-search)).

An acknowledged write clears the submitted draft. If typing continued during the request, the newer draft inherits the acknowledged version and stays queued. Each list refresh merges changes by note ID. Saves, creations and moves to Trash completed during the read stay visible alongside updates from other devices. A background refresh can update a clean editor. A pending draft still takes precedence over the fetched snapshot.

## When the save fails

A stale revision returns HTTP 409. A deleted or missing note returns 404. **Save as copy** creates a new note with the draft contents and leaves the stored original alone. After an interruption, **Retry** resubmits the recovered draft. If SQLite already accepted the edit before the interruption, retrying can report a conflict. **Discard** asks for confirmation, removes the local recovery copy and shows the saved version without creating a duplicate. It also works when the original was deleted.

A note's Markdown can be up to 8 MiB (8,388,608 bytes of UTF-8). Above that, Express returns 413 with code `TOO_LARGE` and the status reads **Too large to save (8 MB limit)**. Shorten the draft or export it before discarding. Retrying or copying the same oversized content would also exceed the limit. Other save failures offer **Retry**. A note with unresolved changes stays protected from being moved to Trash.

### Large notes

Express parses JSON with a 5 MB limit (5,242,880 bytes), and JSON escaping makes a note's request larger than its Markdown: each line break, tab, quote or backslash takes 2 bytes. So a note well under 5 MB can need a request over the limit. When a create or save request wouldn't fit as JSON, [the API client](../frontend/src/api/client.ts) sends it framed instead, as `Content-Type: application/vnd.inkleaf.note`:

```text
{"title":"…","tags":[],"notebookId":"default","expectedUpdatedAt":"…","bytes":4899984}\n
<exactly `bytes` bytes of UTF-8 Markdown>
```

`POST /api/notes` and `PUT /api/notes/:id` accept both forms. A route-scoped raw parser limits the framed request to 8 MiB of Markdown plus 1 MiB of metadata. `decodeNoteRequest` in `@inkleaf/library-archive` checks that the body length matches `bytes` and that the body is valid UTF-8, and rejects metadata that carries its own `markdown`. Then the request takes the same validation and service path as JSON, so every rule above holds: per-note serialization, the `expectedUpdatedAt` comparison in SQL, monotonic `updatedAt`, revision capture in the same transaction, dirty and embedding flags, drafts and recovery, and 409 or 404 with **Save as copy**. **Save as copy** and single-file Markdown import use the same fallback through `api.notes.create`.

Every local write path enforces the limit: create, save, **Save as copy**, Markdown import, Create and link, revision restore and library import all return 413 `TOO_LARGE` rather than store a larger body. Sync pulls don't: a larger note from Atlas, for example one written by another tool, is stored as is so remote data is never dropped. Such a note opens, syncs, moves to Trash and exports. Its title and tags can still change. A change to its body is refused with 413 and stays a draft until you shorten it or discard it. Library export flags these notes, because import leaves them out.

Inkleaf 1.8.0 accepts only JSON saves under 5 MB. A note between that and 8 MiB saved by 1.9.0 syncs to a 1.8.0 device and opens there, but saving an edit on 1.8.0 fails with its own 413 until that device is updated.

The 8 MiB limit is conservative. It leaves room under the 16 MiB BSON document limit for a note plus its fields in Atlas, and for a parent note with two revision snapshots in one revision-sync transaction. Sync pushes and pulls each note on its own, so notes up to this size sync without change. Embedding requests truncate their input, as before.

**Preview of extreme notes on macOS.** A note with hundreds of thousands of short paragraphs opens in Preview in about 3 seconds. If another app asks for the window's accessibility information at that moment, it can take minutes. VoiceOver and window managers such as Magnet do this. WebKit then walks one flat list of every paragraph many times over (`AXObjectCache::performDeferredCacheUpdate`). Text isn't affected, and Edit stays fast.

## Create and link

Choosing **Create “Title”** for a `[[Title]]` reference (in the link dialog or the editor's `[[` list) creates the note and links it. If a note already has that title, the dialog lists it and the row reads **Create another**. Inkleaf first saves the source the usual way, again if typing continues. If a draft still cannot be saved, nothing is sent.

`POST /api/notes/:id/links/create` sends a fresh operation ID, the source's `expectedUpdatedAt`, the token's range and literal text, and the new title. In one SQLite transaction the server checks the version and the token, inserts the new note, rewrites the token as `[Label](inkleaf:note/<new id>)` with the same revision rules as an edit, and stores a receipt keyed by the operation ID. Any failure rolls all of it back.

The source's later saves wait for the request in its save queue. Text typed meanwhile stays in the draft, which is rebased onto the returned version with the link applied, so the next save carries both. A lost reply is retried with the same operation ID: the receipt returns the committed IDs instead of creating another note, and a different request with that ID is refused (409). If every retry loses its reply, the note may exist. A toast offers **Retry**, which sends the same request and may create the note. Before the source's next save, a lookup-only replay (`replayOnly: true`) runs automatically: it adopts a committed create, so that save uses the right version instead of reporting a conflict, and otherwise gets 404 `NOT_COMMITTED` and creates nothing, because the author may have removed the link since the request was lost. This uncertain state lives in memory only. After a reload, a create that committed without the client seeing it makes the next save a 409 conflict draft, kept for **Save as copy**. The picker cannot be closed while a request is in flight.

## When Atlas is available

[The sync loop](../backend/src/services/sync.service.ts) pushes dirty rows using version-checked updates. A newer remote version wins. Pull compares IDs and timestamps before fetching changed bodies. A local edit arriving during that read protects its row from replacement. Clean records missing remotely are permanently removed locally, including those in Trash.

The queue checks that Atlas and SQLite still have the same active version before calling the embedding provider. Mismatched records remain pending without incurring repeated provider calls. Both the remote vector write and local pending-flag reset check the note version. A push that changes the title, body or tags also removes the note's old vector, so semantic search never matches outdated text. If the device has no provider key, the note stays out of semantic search until a device with a key saves a change to its text or restores it from Trash, or `pnpm reembed` runs. No provider key is needed for editing, offline search or Atlas text search. See [hybrid search](hybrid-search.md) for query handling.

## Revision history

A draft is unfinished work in the current webview. A revision is a snapshot of a previously saved note. Its title, Markdown, tags and notebook are stored together. Each stored version takes roughly the space of the full note, plus database and index overhead. Fifty 100 KB snapshots use about 5 MB per device and another 5 MB in Atlas before compression. Large notes can fill a small Atlas tier quickly.

The first change in a five-minute editing interval saves the previous version in the same SQLite transaction as the edit. A failed save rolls both changes back. Autosaves within the interval still update the current note. An explicit replacement or an incoming version starts a fresh interval. A new library has no earlier history to reconstruct. The migration leaves existing notes intact.

### Using history

1. Choose **Version history** from the **⋯** menu and select a timestamp. Switch between **Saved version** and **Current version**. The comparison uses the last saved note. Unsaved drafts stay separate.
2. Choose **Restore as copy** to create a separate note with the earlier contents and a new ID. The original keeps its history.
3. To replace the original, save or discard any pending draft and confirm **Replace current note**. The server checks the version you saw. If the note changed, reopen history to compare again or restore a copy.

The local Express server serves history from SQLite even without Atlas. The list endpoint at `GET /api/notes/:id/revisions` returns summaries. Selecting a revision fetches its body from `GET /api/notes/:id/revisions/:revisionId`. A POST to the same path with `/restore` appended defaults to copy mode. Replace mode requires `expectedUpdatedAt`.

### Device recovery and retention

[Revision sync](../backend/src/services/revision-sync.service.ts) uses a separate `note_revisions` collection in the configured database. Upgrade all devices for consistent capture and purge behavior. Cross-device history uploads require a transaction-capable deployment such as Atlas and access to both collections. The sync loop tries to create an ordinary index on the history collection. Missing index privileges can slow queries but do not block sync. No new API key, Search index, seed or re-embedding is needed.

The sync loop uploads each changed note and up to two of its newest queued snapshots in one MongoDB transaction. A separate pass uploads up to two remaining snapshots per note per cycle. Acknowledgements clear only the committed batch.

If a transaction fails, the app retries the note alone with the same version check. The snapshots stay queued locally. A standalone MongoDB server can sync note content, but a device needs transaction support to upload its queued history. The pending indicator includes notes with unsent history. Check the backend log for history warnings if the count stays above zero.

If two devices write different content with the same timestamp, the pushing device advances its local timestamp and signals a refresh. An edit arriving before the refresh can still use the previous timestamp if the bump was the only change. A subsequent edit or incoming replacement invalidates that exception.

A content-based ID includes the note ID and original version timestamp, so retries converge. A history token in the note lets other devices fetch missing snapshots even when the current content did not change. During a conflict, the newest note wins and the displaced edit is preserved. Only current notes enter search and embedding jobs.

Each store retains up to 50 snapshots per note, newest original versions first. Moving a note to Trash keeps its history. Restore the note to view it. Permanent deletion normally removes the note and its snapshots together. If a transaction fails, sync deletes the version-checked parent first and retries any failed history cleanup before removing the hidden SQLite row. Other devices remove clean copies on their next sync. Switching the configured database re-uploads retained history along with notes.

To recover after losing a device, start an upgraded client with a fresh SQLite store and the same Atlas database, then let sync finish. Only successfully uploaded versions can be recovered this way. Keep an independent backup for accidental purges, retention expiry and database loss.
