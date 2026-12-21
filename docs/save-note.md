# How Inkleaf saves a note

The editor can keep working without Atlas. It needs the local Express server to commit edits to SQLite. The local save message and cloud icon answer different questions.

```text
CodeMirror, title or tags
  → Zustand draft + recovery copy in localStorage
  → per-note save queue (400 ms debounce)
  → PUT /api/notes/:id with expectedUpdatedAt
  → SQLite commit → Saved locally
  → background sync → Atlas document → version-checked embedding
```

## While you type

[MarkdownEditor](../frontend/src/components/editor/MarkdownEditor.tsx) reports changes immediately. CodeMirror owns the live document. A save acknowledgement with identical text leaves the cursor, undo history and Find panel intact. [The save queue](../frontend/src/lib/saveNote.ts) merges them into the current note. Preview and export see that draft before the request starts. Each ID has its own timer and chain of writes. Switching notes leaves the original queue intact. Moving a note to Trash waits for its pending save.

[Draft storage](../frontend/src/lib/drafts.ts) keeps a recovery copy per note in the current webview profile. Only the latest draft is retained. A storage quota error warns the user and leaves the SQLite save running. A newly created note remains selected even if the browser cannot remember that selection.

## When SQLite acknowledges the edit

[The notes route](../backend/src/routes/notes.ts) validates the request. [The service](../backend/src/services/notes.service.ts) updates the row only if it is active and still has the expected timestamp. The same SQL statement advances the version, sets the dirty flag and queues an embedding for content changes. SQLite triggers update FTS when indexed text changes.

An acknowledged write clears the submitted draft. If typing continued during the request, the newer draft inherits the acknowledged version and stays queued. Each list refresh merges changes by note ID. Saves, creations and moves to Trash completed during the read stay visible alongside updates from other devices. A background refresh can update a clean editor. A pending draft still takes precedence over the fetched snapshot.

## When the save fails

A stale revision returns HTTP 409. A deleted or missing note returns 404. **Save as copy** creates a new note with the draft contents and leaves the stored original alone. After an interruption, **Retry** resubmits the recovered draft. If SQLite already accepted the edit before the interruption, retrying can report a conflict. **Discard** asks for confirmation, removes the local recovery copy and shows the saved version without creating a duplicate. It also works when the original was deleted.

If the request exceeds 5 MB, shorten the draft or export it before discarding. Retrying or copying the same oversized content would also exceed the limit. Other save failures offer **Retry**. A note with unresolved changes stays protected from being moved to Trash.

## When Atlas is available

[The sync loop](../backend/src/services/sync.service.ts) pushes dirty rows using version-checked updates. A newer remote version wins. Pull compares IDs and timestamps before fetching changed bodies. A local edit arriving during that read protects its row from replacement. Clean records missing remotely are permanently removed locally, including those in Trash.

The queue checks that Atlas and SQLite still have the same active version before calling the embedding provider. Mismatched records remain pending without incurring repeated provider calls. Both the remote vector write and local pending-flag reset check the note version. No provider key is needed for editing, offline search or Atlas text search. See [hybrid search](hybrid-search.md) for query handling.
