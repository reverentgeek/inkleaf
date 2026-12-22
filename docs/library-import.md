# Library import

**Import library** adds notes from a [library archive](library-export.md) to this device. Open it from the archive-restore button in the header or **File › Import Library…** in the desktop app. The single-note **Import Markdown…** command is unchanged.

Import is additive. It never overwrites, moves to Trash or deletes an existing note. Every imported note gets a fresh ID, even on an empty device that may later join an existing Atlas database. Links between imported notes follow an explicit ID map. Restoring the original IDs for disaster recovery isn't supported.

## What happens

1. **Read.** The webview reads the ZIP and verifies it before anything reaches Express. See [archive checks](#archive-checks). A damaged archive is rejected as a whole, with a list of specific problems. Nothing is logged.
2. **Check each note.** A note over the [note limit](#limits), with a title and tags too long to import, or with links that can't be checked is left out and listed with its reason. Links are parsed only in bodies that contain `inkleaf:note/`, in a dedicated worker with a 30-second limit per body, so the Links panel's worker is never delayed.
3. **Preview.** The webview sends metadata only, in batches of up to 500 notes: ID, title, tags, notebook, dates, trash marker, byte count, SHA-256 and the IDs the note links to. Express compares them with the library and writes nothing: no note, revision, FTS row, link-index entry, sync state, provider call or staging table. Every batch must report the same import receipt number. If another import commits in between, the preview starts over.
4. **Choose.** The dialog shows the counts and lists that need a decision. See [choices](#choices). It discloses that imported notes sync to the configured Atlas database and may trigger billed embedding requests. **Cancel** closes it with nothing written.
5. **Upload.** After confirmation, the webview opens a job with a random 32-hex-digit ID and uploads the chosen bodies. See [uploads](#uploads). Cancelling deletes the job and its staged data.
6. **Commit.** Express verifies everything, rewrites links and inserts all notes and the receipt in one SQLite transaction. See [commit](#commit). Then it requests one sync cycle and queues link indexing. The dialog refreshes notes and Trash without touching drafts.

## Choices

Express classifies each archived note:

- **New** — no matching note. Imported by default. You can skip it.
- **Unchanged** — the note is already here with the same content. **Reuse unchanged** is the default. You can also choose **Import as copy** or **Skip**.
- **Changed** — a matching note exists, but either side changed. You must choose **Import as copy** or **Skip** before importing. **Import all as copies** and **Skip all** apply to every changed note.

A match is either a local note with the same ID, for example one that arrived through sync, or the note an earlier import created or reused from this source ID. Content is compared with a fingerprint: the SHA-256 of a canonical JSON array of the source ID, the body's SHA-256, title, tags, notebook, creation time and whether the note is in Trash. The archive's modification time isn't part of it. For a same-ID note, Express hashes the local body only when its byte length matches. A receipt match is unchanged only if the local note still has the version the import applied and the archived fingerprint equals the recorded one. A note waiting for permanent deletion doesn't count as a match.

The dialog also reports:

- **Same title as a different note here** — a warning only. Titles never decide a match.
- **Notes with links to notes not imported** — links to notes that are skipped, excluded with Trash, rejected or absent from the archive. They stay unresolved. See [ID map](#id-map).
- **Reused notes whose links map differently** — reuse doesn't rewrite the existing note. Its links keep the IDs an earlier import gave each target (`previousTargets` in the preview), or the archive's own IDs for a same-ID note. The dialog compares them with the ID this import gives each target: the existing note's ID for a reused target, a fresh ID for a copy (always different), or a placeholder for a skipped or absent target. Any difference is flagged.
- **New notes that complete earlier links** — see [ID map](#id-map).
- **Can’t be imported** — rejected notes with their reasons.

Import covers active notes by default. If the archive includes Trash, **Import N notes from Trash** stays unchecked until you tick it; until then every trashed note is skipped. Imported Trash stays in Trash.

## ID map

Express builds the complete map before rewriting any Markdown:

- An imported note gets a fresh ObjectId. If it's new and an earlier import left a placeholder for its source ID, it takes that placeholder ID instead, so links from the earlier import resolve. The preview reports it as `placeholder`.
- A reused note maps to the existing local ID.
- Each other link target gets one placeholder ID shared by every reference to it, so the link stays repairable. No note is inserted for it. If an earlier import already recorded a placeholder for that source ID, and no note has taken it since, the same placeholder is reused.

A link is never connected to an unrelated local note, even one that happens to use the source ID. Only bound destinations that the shared parser finds are rewritten, by validated range replacement. Labels, code spans and fences, title references and external URLs keep their exact text. Cycles, self-links and links to notes later in the archive work, because the map exists before any rewrite.

## Uploads

Small notes travel in JSON batches of at most 200 notes and the 5 MB JSON limit, `PUT /api/library/imports/:id/batches/:number`. A note whose one-note batch wouldn't fit under `express.json({ limit: "5mb" })`, counting escapes, is sent in pieces instead:

- `PUT /api/library/imports/:id/notes/:noteId` with the note's metadata as JSON: everything but the body, including `bytes` and `sha256`.
- `PUT /api/library/imports/:id/notes/:noteId/chunks/:index` with `Content-Type: application/octet-stream` and exactly 1 MiB of the UTF-8 body, except the last chunk. A route-scoped raw parser accepts at most 1 MiB.

The JSON limit doesn't change. Every upload is idempotent and checked as it arrives:

- A batch's notes must be part of the job and marked for batches. Each body must match its `bytes` and `sha256`, and its metadata the previewed fingerprint. Repeating a batch with the same contents succeeds, and so does a note already staged with the same metadata and digest under another batch number. Different contents under the same number, or different details for a staged note, return `409 IMPORT_BATCH_CONFLICT`.
- A chunk must have the exact length its index implies. Repeating identical bytes succeeds. Different bytes for a stored chunk return `409 IMPORT_CHUNK_CONFLICT`.
- Metadata must match the previewed fingerprint and size. Identical repeats succeed; different ones return `409 IMPORT_NOTE_CONFLICT`.

Each upload validates first, then stages without awaiting anything: it inserts with `ON CONFLICT DO NOTHING` and compares what's stored. So concurrent identical retries all succeed, and a race never surfaces as a server error.

The webview retries each request up to four times on network errors and 502–504 responses. Uploads go to TEMP tables on the backend's SQLite connection, which never take the database write lock. A job expires 10 minutes after its last request or 2 hours after creation. Closing the connection or restarting the backend discards every staged upload. At most two jobs can be open.

## Commit

`POST /api/library/imports/:id/commit`:

1. **Completeness.** Missing notes or chunks return `409 IMPORT_INCOMPLETE` with `missing: { notes, chunks: [{ id, indexes }] }`. The webview uploads them again and retries, at most twice.
2. **Verification.** Each chunked body is reassembled and checked against the manifest's byte count and SHA-256, then decoded as strict UTF-8. A mismatch returns `422 IMPORT_CORRUPT` with the note ID, and nothing is published.
3. **Freshness.** Express classifies every entry again. If anything differs from what the preview observed, or another import committed since, it returns `409 IMPORT_STALE` with the changed note IDs. The dialog says so, previews again and asks again only about the changed notes.
4. **Rewrite.** Bodies that contain the link prefix are parsed in a worker thread with a 60-second limit each, outside the write lock, and the rewritten text is staged.
5. **Transaction.** `BEGIN IMMEDIATE` rechecks the observed versions, the receipt number, that no note with an archived source ID appeared since the preview (for example through a sync pull) unless it was the previewed same-ID match, and that no new ID is taken, then inserts every note with one `INSERT … SELECT` from staging, writes the receipt and commits. Imported notes keep title, body, tags, notebook, creation time and trash state, including `deleted_at`. Their `updated_at` is the local commit time. The archive's modification time is kept in the receipt. They get `dirty = 1`, `purge_pending = 0` and `embedding_pending = 1` for non-empty bodies. Imported Trash keeps that pending embedding, and the embedding queue skips deleted notes until they're restored, so they stay out of search and provider calls. The insert trigger queues link indexing.
6. After `COMMIT`, staging is released, `requestSync()` runs once and the link indexer starts. A replayed or failed commit doesn't request a sync.

Any failure before `COMMIT` rolls back every note and the receipt. Failures other than an incomplete upload are final for the job. Retry by importing again.

### Receipts

`library_import_receipts` holds one row per committed import: its ID, a hash of the job request, the archive's export time, the commit time and counts. `library_import_entries` holds the ID map: for each source ID, the local ID, whether it was imported, reused or a placeholder, the fingerprint, the archive's modification time and the version the import applied. Receipts never hold a second copy of note bodies or titles.

A commit whose reply is lost can be retried safely. A committed job returns its receipt with `replayed: true` and writes nothing. Concurrent commit requests share one result. `POST /api/library/imports` with the same request also returns the receipt once committed. If the webview still can't reach Express after its retries, it asks `GET /api/library/imports/:id`. If it can't confirm either way, it says so: opening **Import library** again offers the imported notes for reuse, never copies.

## Import API

Responses use the same error shape as the rest of the API, `{ error, code, … }`. The service never logs bodies, titles, archive paths or archive contents.

| Request | Result |
| --- | --- |
| `POST /api/library/imports/preview` with `{ notes: [{ id, title, tags, notebookId, createdAt, updatedAt, deletedAt, bytes, sha256, targets }] }` | `200` with `{ notes: [{ id, fingerprint, status, match, local, previousTargets, sameTitle }], placeholders, receiptSeq }`. At most 500 notes and 10,000 targets per note. No writes. |
| `POST /api/library/imports` with `{ id, exportedAt, receiptSeq, entries: [{ id, action, fingerprint, bytes, upload, observed }] }` | `201` with the job status. `action` is `import` or `reuse`; `reuse` needs an exact match. `upload` is `batch` or `chunks` for imports and `null` for reuse. The same request again returns the job, or its receipt once committed. A different request under the same ID returns `409 IMPORT_ID_CONFLICT`. `429 IMPORT_BUSY` with two open jobs. `413 IMPORT_TOO_LARGE` over the archive body limit. |
| `PUT /api/library/imports/:id/batches/:number` | `200 { staged }`. See [uploads](#uploads). |
| `PUT /api/library/imports/:id/notes/:noteId` | `200`. Metadata for a chunked note. |
| `PUT /api/library/imports/:id/notes/:noteId/chunks/:index` | `200`. One binary chunk. `413` over 1 MiB. |
| `POST /api/library/imports/:id/commit` | `200` with the receipt: `{ id, state: "committed", committedAt, exportedAt, counts: { imported, active, trash, reused, placeholders }, idMap, replayed }`. Errors as described in [commit](#commit). |
| `GET /api/library/imports/:id` | `{ id, state, expiresAt, missing, receipt }`. `state` is `uploading`, `committing` or `committed`. |
| `DELETE /api/library/imports/:id` | `204`. Cancels uncommitted work only. Never removes imported notes. |

Unknown, expired, cancelled or restarted jobs return `404 IMPORT_NOT_FOUND`.

## Desktop file access

The desktop app reads an archive only through the open dialog. The dialog adds the chosen path to the fs scope at runtime. `fs:allow-read-file` is granted with no path of its own, so `readFile` works only on dialog-granted paths, and the existing `fs:allow-stat` permission lets the app check the size first. A multi-gigabyte pick fails before any byte is read. `pnpm test:desktop` checks that an ungranted path is refused and that a sparse 400 MiB file is rejected before reading.

## Archive checks

`readLibraryArchive` in `@inkleaf/library-archive/reader` reads the central directory before decompressing anything, then checks each entry's local header. It rejects:

- Names that are empty, absolute, contain a drive letter, backslash, control character, `.` or `..` segment or an empty segment, or that aren't marked or valid as UTF-8.
- Symbolic links, other non-regular files and any directory but `notes/`.
- Encrypted entries, compression other than stored or DEFLATE, ZIP64, multi-disk archives, overlapping entries and sizes that disagree with the local header.
- Duplicate paths after NFC normalization and case folding.
- More entries than 10,002, total expanded size above the body limit plus 32 MiB for the manifest, or an entry over 64 KiB that expands more than 1,100 times its compressed size.
- A missing, oversized, damaged, non-UTF-8 or invalid manifest, using `validateLibraryManifest`: unsupported versions, duplicate IDs, bad timestamps and trash markers in an archive without Trash.
- Bodies that are missing, unlisted, a different size from the manifest, fail their CRC or SHA-256, or aren't valid UTF-8.

Decompression stops as soon as an entry exceeds its declared size.

## Limits

| Limit | Value |
| --- | --- |
| Archive file | 320 MiB, checked before reading |
| Notes per archive | 10,000 |
| Total Markdown | 256 MiB |
| Markdown per note | 8 MiB (8,388,608 bytes), the same as a save |
| Title and tags per note | 1 MiB as JSON |
| Link targets per note | 10,000 |

The dialog states these limits before you choose a file.

### Measurements

`pnpm --filter backend exec tsx scripts/benchmark-import.ts [notes] [--large] [--pad=KB]` runs preview, staging and commit against a temporary SQLite file on an Apple silicon Mac. About 60% of notes link to three others, a few outside the archive. One in twenty is in Trash. `--large` adds both reference notes.

| Library | Markdown | Staging | Commit | Write transaction |
| --- | --- | --- | --- | --- |
| 2,000 notes | 1.1 MB | 50 ms | 0.45 s | 15 ms |
| 2,000 notes and both reference notes | 10.7 MB | 57 ms | 0.52 s | 81 ms |
| 10,000 notes and both reference notes | 15.2 MB | 220 ms | 1.9 s | 139 ms |
| 10,000 notes of about 25 KB and both reference notes | 250.2 MB | 0.8 s | 43.6 s | 1.76 s |

Only the write transaction holds the SQLite write lock and blocks Express. Verification, reassembly and link rewriting yield between notes. In the largest run, most of the commit was parsing 6,000 linked 25 KB bodies in the worker. The backend's resident memory peaked near 1 GB in that run, because staging, the strings being rewritten and the benchmark's own copy of the library were all in memory.

## Tests

- `packages/library-archive/tests/reader.test.ts` covers the archive checks with crafted ZIPs.
- `backend/tests/library-import.test.ts` covers preview without writes, ID mapping, reuse, divergence, stale previews, chunk retries and conflicts, corrupt and missing chunks, cancellation, expiry, a restart before and after commit, lost replies, rollback, framed saves and logging.
- `frontend/tests/library-import.test.mjs` runs the dialog in Chromium: Trash left out by default, round trip and reimport, a conflicting edit, an omitted trashed target, rejected files, cancellation mid-upload, a lost commit reply, a corrupted chunk, and both reference notes through export, chunked import with dropped requests, editing and saving.
- `pnpm test:desktop` restores the native export into an emptied library from **File › Import Library…**, then edits and saves both reference notes in WKWebView.
