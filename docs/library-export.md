# Library export

**Export library** saves every saved note as Markdown in one ZIP archive. Open it from the archive button in the header or **File › Export Library…** in the desktop app. The single-note **Export as Markdown** command is unchanged.

The archive holds current saved note content only. It isn't a full device backup. Revision history, unsaved drafts, embeddings, credentials, sync metadata, saved searches and preferences are left out.

## What gets exported

- Active notes by default. Notes in Trash are included only when you check **Include notes in Trash**. Notes waiting for permanent deletion are never included.
- The last version SQLite acknowledged, including local saves that haven't synced. The dialog says when Atlas is offline or changes are waiting to sync.
- Before the snapshot, the dialog sends pending edits with `flushNote`. If any draft still differs from SQLite, it lists those notes. You can cancel, or export only their saved versions. Drafts are never written into the archive and stay available for **Retry**.

## Format v1

One ZIP contains `manifest.json` and one UTF-8 Markdown body per note under `notes/`. The shared package [`@inkleaf/library-archive`](../packages/library-archive/src/index.ts) defines the types and `validateLibraryManifest`.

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

- `exportedAt` is the snapshot time. Notes are listed by creation time, then ID.
- Each body is the exact bytes SQLite holds, with no frontmatter, no added or removed whitespace and CRLF preserved. Metadata lives only in the manifest.
- Manifest IDs are authoritative. The path only locates the body.
- `deletedAt` is null for active notes. A trashed note from an older store without a trash timestamp uses its `updatedAt`.
- An empty `notebookId`, which older writes or sync could store, exports as `default`.
- Timestamps must fall in the years 0000–9999 to serialize canonically. If a selected note's date is outside that range, the export stops before copying anything and names the note.
- Bodies are written first and `manifest.json` last. Read entries through the ZIP central directory, not in stream order.
- Entries use DEFLATE with the UTF-8 filename flag. Entry times are each note's `updatedAt`, clamped to the ZIP range of 1980 to 2099.

The validator rejects unknown fields, unsupported versions, IDs other than 24 lowercase hex digits, duplicate IDs, unsafe or duplicate paths after NFC normalization and case folding, non-canonical ISO timestamps, and trash markers when `includesTrash` is false. It doesn't require `createdAt` to precede `updatedAt`, because synced and seeded notes don't guarantee that.

### Filenames

`notes/<stem>--<full id>.md`, where the stem comes from the title:

1. Replace lone surrogates with U+FFFD and drop bidirectional control characters.
2. Replace `/ \ : * ? " < > |` and control characters, including tabs and line breaks, with spaces. Collapse whitespace.
3. Normalize to NFC after those removals, then trim leading and trailing spaces and dots.
4. Prefix `_` when the part before the first dot is a Windows device name such as `CON`, `NUL`, `COM1` or `LPT9`.
5. Truncate to 100 UTF-8 bytes, including any prefix, on a grapheme boundary, so emoji sequences stay whole.
6. Use `Untitled` if nothing remains. Repeat until the stem no longer changes, so `noteFileStem` is a fixed point and every generated path passes the validator. A seeded test checks 5,000 hostile titles.

Non-Latin titles keep their characters. The full ID makes each path unique. Validation issues carry the note's ID and title, and `describeManifestIssue` names the note for people.

## Export API

Express owns the snapshot. The webview owns the file dialog, destination and ZIP. Responses are `Cache-Control: no-store`, and the service never logs bodies, titles or paths.

| Request | Result |
| --- | --- |
| `POST /api/library/exports` with `{ "includeTrash": boolean }` | `201` with `{ id, snapshotAt, expiresAt, includesTrash, counts: { active, trash, total }, bodyBytes, unsynced, cursor }`. `400 INVALID_REQUEST` without an explicit boolean. `413 EXPORT_TOO_LARGE` with counts and limits when over a limit. `422 EXPORT_INVALID_NOTE` with `noteId` when a note's date can't be exported. `429 EXPORT_BUSY` when two jobs are already open. `507 EXPORT_NO_SPACE` when the temporary copy runs out of disk space. |
| `GET /api/library/exports/:id?cursor=<cursor>` | `200` with `{ notes: [{ id, title, markdown, tags, notebookId, createdAt, updatedAt, deletedAt }], nextCursor }`. Pages are read once and in order. Repeating only the latest cursor serves the same page again, including the final one, so a lost reply can be retried. Another cursor returns `409 EXPORT_CURSOR`. The final page has `nextCursor: null`. Unknown, expired or released jobs return `404 EXPORT_NOT_FOUND`. |
| `DELETE /api/library/exports/:id` | Releases the job. `204`, whether or not it still exists. The client sends it after finishing, failing or cancelling. |

Creating a job reads the totals from `notes` first, then checks the limits and timestamps, then copies the selected rows into a TEMP table on the backend's SQLite connection. All of that happens in one read transaction, so the totals and the copy describe the same snapshot, and an oversized library costs no temporary space. The transaction ends before the response is sent, so no file I/O or user interaction happens inside it. Later edits, sync pulls and trash changes don't affect the copy. Pages hold at most 200 notes and about 4 MB of Markdown, with at least one note per page. The client retries a page once with the same cursor after a network error. A job expires 2 minutes after its last request or 30 minutes after creation. TEMP tables disappear with the connection, so a backend restart discards every job.

## Writing the file

- **Browser** — collects compressed chunks into Blobs and starts a download only after the archive is complete.
- **Desktop** — asks for a destination first, then creates the snapshot. Only after the snapshot passes its checks does it create `<name>.<random>.inkleaf-partial` beside the destination and stream into it. It checks that every write stores all bytes, compares the final size with the bytes written, then renames the temporary file over the destination. The destination itself is never opened, truncated or removed. Cancellation or any error removes only the temporary file, so an existing archive stays intact and the destination never holds a partial archive.

The capability grants `open`, `stat`, `rename` and `remove` only on `$HOME/**/*.inkleaf-partial`. On Unix, Tauri scopes don't match path components that start with a dot, which is why the temporary name has no leading dot. The save dialog grants the chosen file, which the final rename needs. Outside `$HOME`, or inside a hidden folder, the temporary file is refused and the export stops before writing anything, with a message asking for a folder in your home folder.

Errors name the cause without the path: cancellation, a location outside the allowed scope, missing permission, a full disk, an incomplete write, an expired job, a note that can't be exported or a library over the limits.

## Limits

| Limit | Value |
| --- | --- |
| Notes per archive | 10,000 |
| Total Markdown | 256 MiB, measured as UTF-8 bytes |
| Filename stem | 100 UTF-8 bytes |

Express checks the limits when it creates the snapshot, before copying anything or serving a page. The webview checks them again while reading pages. Either way, the export fails before anything reaches the destination.

### Measurements

The export pipeline in headless Chromium on an Apple silicon Mac: Express paging, JSON, fflate DEFLATE level 6 and a Blob download. Synthetic prose with Latin, accented and CJK words.

| Library | Markdown | Archive | Elapsed | Peak JS heap growth |
| --- | --- | --- | --- | --- |
| 2,000 notes | 10.8 MB | 3.3 MB | 0.5 s | 26 MB |
| 2,000 notes and five 4.9 MB notes | 35.3 MB | 8.3 MB | 1.4 s | 61 MB |
| 2,000 notes and twenty 4.9 MB notes | 108.8 MB | 23.2 MB | 4.7 s | 148 MB |
| 2,000 notes and 49 4.9 MB notes | 250.9 MB | 52.1 MB | 10.3 s | 279 MB |
| 10,000 notes | 55.4 MB | 16.7 MB | 3.3 s | 152 MB |

Peak heap growth is sampled before garbage collection, so it mostly reflects short-lived page strings and compressor buffers. With collection forced during a 2,000-note run, retained heap stayed near 6 MB. The desktop runner checks native output against Chromium output for the shared fixtures, but doesn't measure WKWebView memory.

### Desktop checks

`pnpm test:desktop` builds the app with the `desktop-test` Cargo feature. It adds one command that grants a path to the fs scope exactly as the save dialog does after a selection, so the test runs against the production capability. Release builds don't include it. Over an existing archive, the runner cancels the dialog, then tries a folder outside `$HOME`, an oversized library, a failing page, a cancellation mid-stream and a missing folder. It checks that the temporary file held bytes during the interrupted exports, is gone afterwards and that the earlier archive is unchanged. Then it exports successfully and compares the native archive with a Chromium export of the same library.

### Choosing fflate

| Library | Result |
| --- | --- |
| fflate 0.8.4 | Chosen. Pure JavaScript with no workers, so the desktop CSP needs no change. Streams one entry at a time through a callback for progress, cancellation and backpressure, and provides the streaming reader an importer needs. About 6 KB gzipped for the parts used. |
| client-zip 2.5 | Fastest, but stores without compression. The 2,000-note archive was 11.9 MB instead of 3.4 MB. Writes archives only. |
| zip.js 2.26 | Same compression and speed, but about 71 KB gzipped and uses Web Workers by default, which `script-src 'self'` blocks unless disabled. |
