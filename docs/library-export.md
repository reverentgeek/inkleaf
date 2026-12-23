# Library export

**Export library** saves every saved note as Markdown in one ZIP archive. Open it from the archive button in the header or **File › Export Library…** in the desktop app. The single-note **Export as Markdown** command also writes a temporary file first in the desktop app. Outside your home folder or in a hidden folder the capability refuses the temporary file, so it writes a new file directly there and tells you if that file may be incomplete. It never opens an existing file for writing. If it can't replace one by renaming, or the file is a symbolic link or read-only, it stops and asks for a new name.

The archive holds current saved note content only. It isn't a full device backup. Revision history, unsaved drafts, embeddings, credentials, sync metadata, saved searches and preferences are left out.

## What gets exported

- Active notes by default. Notes in Trash are included only when you check **Include notes in Trash**. Notes waiting for permanent deletion are never included.
- The last version SQLite acknowledged, including local saves that haven't synced. The dialog says when Atlas is offline or changes are waiting to sync.
- Before the snapshot, the dialog sends pending edits with `flushNote`. If any draft still differs from SQLite, it lists those notes. You can cancel, or export only their saved versions. Drafts are never written into the archive and stay available for **Retry**.
- Every note exports in full, whatever its size. Notes over the 8 MiB note limit, which only sync can store, are listed before the export and counted afterwards (`overNoteLimit` in the job), because import leaves them out. Notes within the limit but too large for one JSON request don't warn: [Import library](library-import.md) restores them in 1 MiB pieces. See [Import size](#import-size).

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
      "bytes": 12,
      "sha256": "e061a35db492f7e08ca52047ade0d44bb7721d6978f915a8112afd4ac77e43d8",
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

- The example body is `# 果樹園\n`.
- `exportedAt` is the snapshot time. Notes are listed by creation time, then ID.
- Each body is the exact bytes SQLite holds, with no frontmatter, no added or removed whitespace and CRLF preserved. Metadata lives only in the manifest.
- `bytes` is the body's UTF-8 length and `sha256` the lowercase hex SHA-256 of its exact bytes. Both are required. The webview computes them from the bytes it compresses, with WebCrypto, and falls back to a JavaScript SHA-256 where WebCrypto isn't available. An importer checks each body with `verifyNoteBody(entry, body)`, which compares the length first, then the digest. It never throws. A missing body, a body that isn't a `Uint8Array` or an entry with a malformed `bytes` or `sha256` returns an issue that names the note, like a mismatch does.
- Manifest IDs are authoritative. The path only locates the body.
- `deletedAt` is null for active notes. A trashed note from an older store without a trash timestamp uses its `updatedAt`.
- An empty `notebookId`, which older writes or sync could store, exports as `default`.
- Timestamps must fall in the years 0000–9999 to serialize canonically. If a selected note's date is outside that range, the export stops before copying anything and names the note.
- Bodies are written first and `manifest.json` last, so the manifest can describe bytes that were already written. Readers must locate entries through the ZIP central directory. A reader that scans local headers in stream order meets every body before it knows the manifest, and can't tell an archive with a missing manifest from one that's still arriving.
- Entries use DEFLATE with the UTF-8 filename flag. Entry times are each note's `updatedAt`, clamped to the ZIP range of 1980 to 2099.

The validator rejects unknown fields, missing fields, a `bytes` that isn't a non-negative integer or exceeds the 256 MiB body limit, listed `bytes` that total more than that limit, more than 10,000 notes (checked before any entry), a `sha256` that isn't 64 lowercase hex digits, unsupported versions, IDs other than 24 lowercase hex digits, duplicate IDs, unsafe or duplicate paths after NFC normalization and case folding, non-canonical ISO timestamps, and trash markers when `includesTrash` is false. It doesn't require `createdAt` to precede `updatedAt`, because synced and seeded notes don't guarantee that. Because the size bounds come from the manifest, an importer can reject an oversized archive before decompressing any body, then check every body's actual length with `verifyNoteBody`.

### Filenames

`notes/<stem>--<full id>.md`, where the stem comes from the title:

1. Replace lone surrogates with U+FFFD and drop bidirectional control characters.
2. Replace `/ \ : * ? " < > |` and control characters, including tabs and line breaks, with spaces. Collapse whitespace.
3. Normalize to NFC after those removals, then trim leading and trailing spaces and dots.
4. Prefix `_` when the part before the first dot is a Windows device name such as `CON`, `NUL`, `COM1` or `LPT9`.
5. Truncate to 100 UTF-8 bytes, including any prefix, on a grapheme boundary, so emoji sequences stay whole.
6. Use `Untitled` if nothing remains. Repeat until the stem no longer changes, so `noteFileStem` is a fixed point and every generated path passes the validator. A seeded test checks 5,000 hostile titles.

Non-Latin titles keep their characters. The full ID makes each path unique. Validation issues carry the note's ID and title, and `describeManifestIssue` names the note for people.

## Import size

Express parses JSON requests with `express.json({ limit: "5mb" })`, which body-parser counts as 5,242,880 bytes of request body. A restore uploads small notes as JSON batches, so the limit applies to the escaped note, not the Markdown file. The shared package defines the batch body for `PUT /api/library/imports/:id/batches/:number` as `LibraryImportBatch`, `{ "notes": [LibraryImportNote] }`, where each note is the exported record plus `bytes` and `sha256`. The job ID and batch number travel in the URL. A batch holding one note is the smallest request that can carry that note, so it must fit:

```text
importRequestBytes = UTF-8 length of JSON.stringify({ id, title, markdown, tags,
                       notebookId, createdAt, updatedAt, deletedAt })
                     + IMPORT_ENVELOPE_RESERVE_BYTES (170)
fits when importRequestBytes <= IMPORT_REQUEST_LIMIT_BYTES (5,242,880)
```

The reserve is `IMPORT_BATCH_ENVELOPE_BYTES`, 106 bytes, plus a 64-byte margin. The envelope is the `{"notes":[…]}` wrapper (12 bytes), `"bytes"` sized at the 9-digit body limit (18 bytes) and `"sha256"` (76 bytes). A test serializes the largest valid one-note batch and checks it against the rule byte for byte. Don't add members to the note or the batch without updating the envelope.

Escaping counts. Line breaks, tabs, quotes and backslashes take 2 bytes, and other control characters take 6. A note that doesn't fit isn't rejected: the import sends its metadata as JSON and its exact UTF-8 bytes in 1 MiB binary chunks, and Express verifies the reassembled length and SHA-256 before the commit. See [library import](library-import.md#uploads). The two reference notes in `largeNoteFixtures()` exercise both sides of the rule: **Almost full** has 5,119,373 Markdown bytes and a 5,242,848-byte save request that fits, but its one-note import batch doesn't. **Short paragraphs** has 4,899,984 Markdown bytes and a 5,308,438-byte save request.

1.9.0 development briefly warned about these notes before exporting, with a read-only `GET /api/library/preflight`. Chunked import replaced that warning, so the route and the **Export anyway** step are gone. The archive format is unchanged.

## Export API

Express owns the snapshot. The webview owns the file dialog, destination and ZIP. Responses are `Cache-Control: no-store`, and the service never logs bodies, titles or paths.

| Request | Result |
| --- | --- |
| `POST /api/library/exports` with `{ "includeTrash": boolean }` | `201` with `{ id, snapshotAt, expiresAt, includesTrash, counts: { active, trash, total }, bodyBytes, unsynced, overNoteLimit, cursor }`. `400 INVALID_REQUEST` without an explicit boolean. `413 EXPORT_TOO_LARGE` with counts and limits when over a limit. `422 EXPORT_INVALID_NOTE` with `noteId` when a note's date can't be exported. With two jobs already open, the oldest job that has never served a page is released to make room. Such a job was most likely abandoned before its first read. `429 EXPORT_BUSY` only when both open jobs are mid-stream. `507 EXPORT_NO_SPACE` when the temporary copy runs out of disk space. |
| `GET /api/library/exports/:id?cursor=<cursor>` | `200` with `{ notes: [{ id, title, markdown, tags, notebookId, createdAt, updatedAt, deletedAt }], nextCursor }`. Pages are read once and in order. Repeating only the latest cursor serves the same page again, including the final one, so a lost reply can be retried. Another cursor returns `409 EXPORT_CURSOR`. The final page has `nextCursor: null`. Unknown, expired or released jobs return `404 EXPORT_NOT_FOUND`. |
| `DELETE /api/library/exports/:id` | Releases the job. `204`, whether or not it still exists. The client sends it after finishing, failing or cancelling, and with `keepalive` on `pagehide`, so closing or reloading the window releases the job too. |

Creating a job reads the totals from `notes` first, then checks the limits and timestamps, then copies the selected rows into a TEMP table on the backend's SQLite connection. All of that happens in one read transaction, so the totals and the copy describe the same snapshot, and an oversized library costs no temporary space. The transaction ends before the response is sent, so no file I/O or user interaction happens inside it. Later edits, sync pulls and trash changes don't affect the copy. Pages hold at most 200 notes and about 4 MB of Markdown, with at least one note per page. The client retries a page once with the same cursor after a network error. A job expires 2 minutes after its last request or 30 minutes after creation. TEMP tables disappear with the connection, so a backend restart discards every job.

## Writing the file

The desktop app shows the save dialog first, and only then does the export create its snapshot, so time spent in the dialog can't expire a job.

- **Browser** — collects compressed chunks into Blobs and starts a download only after the archive is complete.
- **Desktop** — asks for a destination before creating the snapshot. Only after the snapshot passes its checks does it create `<name>.<random>.inkleaf-partial` beside the destination and stream into it. It checks that every write stores all bytes, compares the final size with the bytes written, then renames the temporary file over the destination. The destination itself is never opened, truncated or removed. Cancellation or any error removes only the temporary file, so an existing archive stays intact and the destination never holds a partial archive.

The capability grants `open`, `stat`, `rename` and `remove` only on `$HOME/**/*.inkleaf-partial`. On Unix, Tauri scopes don't match path components that start with a dot, which is why the temporary name has no leading dot. The save dialog grants the chosen file, which the final rename needs. Outside `$HOME`, or inside a hidden folder, the temporary file is refused and the export stops before writing anything, with a message asking for a folder in your home folder.

Errors name the cause without the path: cancellation, a location outside the allowed scope, missing permission, a full disk, an incomplete write, an expired job, a note that can't be exported or a library over the limits.

## Limits

| Limit | Value |
| --- | --- |
| Notes per archive | 10,000 |
| Total Markdown | 256 MiB, measured as UTF-8 bytes |
| `manifest.json` | 32 MiB uncompressed |
| Filename stem | 100 UTF-8 bytes |

The first three limits stop an export. A long title only shortens its filename stem. [Import](library-import.md#limits) applies the same archive limits and an 8 MiB limit per note.

Express checks the note count and total Markdown when it creates the snapshot, before copying anything or serving a page. The webview checks them again while reading pages. It also adds up the exact manifest size (`manifestNoteBytes`) as it goes and stops once the manifest would pass `maxManifestBytes`, naming the note with the most metadata. Only unusually long titles or tags reach that limit. In every case, the export fails before anything reaches the destination.

Some notes export in full although import leaves them out: a title and tags over 1 MiB as JSON, or links in a body with a paragraph too long, or [too dense](library-import.md#dense-notes), to check. Both sides apply the same rules, `importRefusal` in `lib/importRules.ts`, and the dialog names these notes with the reason after the export. It lists notes that mention more than 10,000 different note addresses as ones an import *may* leave out, because it counts them without parsing and an address in a code sample isn't a link.

The reader's other limits can't refuse a finished export. The archive has at most one entry per note plus the manifest, within the 10,002 allowed. Paths come from `notePath`. DEFLATE stays below 1,032:1, under the 1,100:1 ratio check. Bodies and manifest at their limits total 288 MiB before compression, which leaves 32 MiB of the 320 MiB file limit for headers.

### Measurements

The export pipeline in headless Chromium on an Apple silicon Mac: Express paging, JSON, fflate DEFLATE level 6 and a Blob download. Synthetic prose with Latin, accented and CJK words.

| Library | Markdown | Archive | Elapsed | Peak JS heap growth |
| --- | --- | --- | --- | --- |
| 2,000 notes | 10.8 MB | 3.3 MB | 0.5 s | 26 MB |
| 2,000 notes and five 4.9 MB notes | 35.3 MB | 8.3 MB | 1.4 s | 61 MB |
| 2,000 notes and twenty 4.9 MB notes | 108.8 MB | 23.2 MB | 4.7 s | 148 MB |
| 2,000 notes and 49 4.9 MB notes | 250.9 MB | 52.1 MB | 10.3 s | 279 MB |
| 10,000 notes | 55.4 MB | 16.7 MB | 3.3 s | 152 MB |

Those runs predate `bytes` and `sha256`. Running the same bundle with and without per-note hashing against one backend:

| Library | Without hashing | With hashing | Archive growth |
| --- | --- | --- | --- |
| 2,000 notes, three runs each | 479–528 ms, median 497 ms | 529–594 ms, median 547 ms | 3.27 MB to 3.37 MB |
| 2,000 notes and 49 4.9 MB notes, two runs each | 10.8–10.9 s | 11.2–11.4 s | 52.13 MB to 52.23 MB |

The second row included an import-size question that 1.9.0 development asked before exporting and has since removed. Peak heap growth was within run-to-run noise, 25–43 MB and 269–336 MB. Digests add about 100 bytes per manifest entry, and hex compresses poorly. Directly in Node, WebCrypto hashed 5 MB in 2 ms and the JavaScript fallback in 100 ms.

Peak heap growth is sampled before garbage collection, so it mostly reflects short-lived page strings and compressor buffers. With collection forced during a 2,000-note run, retained heap stayed near 6 MB. The desktop runner checks native output against Chromium output for the shared fixtures, but doesn't measure WKWebView memory.

### Desktop checks

`pnpm test:desktop` builds the app with the `desktop-test` Cargo feature. It adds test-only commands. One grants a path to the fs scope exactly as the save dialog does after a selection, so the test runs against the production capability. The others click menu items, answer file panels and report process IDs. The window opens behind the others. `native.mjs` and `memory.mjs` show real file panels, which macOS puts in front, so they need `--show-dialogs`. Release builds don't include it. Over an existing archive, the runner cancels the dialog, then tries a folder outside `$HOME`, a library over the limits, a failing page, a cancellation mid-stream and a missing folder. It checks that the temporary file held bytes during the interrupted exports, is gone afterwards and that the earlier archive is unchanged. Then it exports successfully, checks every entry's `bytes` and `sha256` against the archived body and compares the native archive with a Chromium export of the same library.

### Choosing fflate

| Library | Result |
| --- | --- |
| fflate 0.8.4 | Chosen. Pure JavaScript with no workers, so the desktop CSP needs no change. Streams one entry at a time through a callback for progress, cancellation and backpressure, and provides the streaming reader an importer needs. About 6 KB gzipped for the parts used. |
| client-zip 2.5 | Fastest, but stores without compression. The 2,000-note archive was 11.9 MB instead of 3.4 MB. Writes archives only. |
| zip.js 2.26 | Same compression and speed, but about 71 KB gzipped and uses Web Workers by default, which `script-src 'self'` blocks unless disabled. |
