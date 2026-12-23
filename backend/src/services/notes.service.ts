// Notes CRUD backed by the local SQLite store (offline source of truth).
// Every write marks the row dirty and nudges the sync engine, which pushes
// changes to MongoDB Atlas in the background when a connection is available.
import { ObjectId } from "mongodb";
import { MAX_NOTE_BYTES } from "@inkleaf/library-archive";
import { getSqlite, parseTags, rowToNote, type NoteRow } from "../db/sqlite.js";
import { requestSync } from "./sync.service.js";
import type { NoteDTO } from "../types/index.js";
import { captureRevision, getRevision } from "./revisions.service.js";
import { requestLinkIndex } from "./links.service.js";

/**
 * A local write would make a note's Markdown larger than MAX_NOTE_BYTES.
 * The error handler answers 413 `TOO_LARGE`. Sync pulls don't use these
 * write paths, so larger remote notes are still stored, never dropped.
 */
export class NoteTooLargeError extends Error {
  constructor() {
    super(`Note exceeds the ${MAX_NOTE_BYTES / 1024 / 1024} MB limit`);
    this.name = "NoteTooLargeError";
  }
}

/** Throw NoteTooLargeError when `markdown` is over the note limit. */
export function assertNoteSize(markdown: string): void {
  // UTF-8 is at most 3 bytes per UTF-16 unit; count only near the limit.
  if (markdown.length * 3 > MAX_NOTE_BYTES && Buffer.byteLength(markdown, "utf8") > MAX_NOTE_BYTES)
    throw new NoteTooLargeError();
}

export async function listNotes(notebookId?: string): Promise<NoteDTO[]> {
  const db = getSqlite();
  const rows = (notebookId
    ? db
        .prepare(
          "SELECT * FROM notes WHERE deleted = 0 AND notebook_id = ? ORDER BY updated_at DESC",
        )
        .all(notebookId)
    : db
        .prepare(
          "SELECT * FROM notes WHERE deleted = 0 ORDER BY updated_at DESC",
        )
        .all()) as unknown as NoteRow[];
  return rows.map(rowToNote);
}

export async function getNoteById(id: string): Promise<NoteDTO | null> {
  const row = getSqlite()
    .prepare("SELECT * FROM notes WHERE id = ? AND deleted = 0")
    .get(id) as unknown as NoteRow | undefined;
  return row ? rowToNote(row) : null;
}

export async function createNote(
  data: Pick<NoteDTO, "title" | "markdown" | "tags" | "notebookId">,
): Promise<NoteDTO> {
  // Generate a real ObjectId locally so the note round-trips to Atlas
  // with the same _id once the sync engine pushes it.
  assertNoteSize(data.markdown || "");
  const id = new ObjectId().toHexString();
  const now = Date.now();

  getSqlite()
    .prepare(
      `INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, dirty, embedding_pending)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      id,
      data.title || "",
      data.markdown || "",
      JSON.stringify(data.tags || []),
      data.notebookId || "default",
      now,
      now,
      data.markdown ? 1 : 0,
    );

  // The insert trigger already queued link indexing in the same write.
  requestSync();
  requestLinkIndex();
  return (await getNoteById(id))!;
}

type NoteFields = Partial<
  Pick<NoteDTO, "title" | "markdown" | "tags" | "notebookId">
>;

/**
 * Writes an edit inside the caller's open transaction, exactly as a normal
 * save: guarded by the expected version, capturing a displaced revision,
 * advancing `updated_at` monotonically and marking the row dirty. Returns
 * false on a version conflict, leaving the caller to roll back.
 */
export function writeNoteUpdate(
  existing: NoteRow,
  data: NoteFields,
  expectedUpdatedAt: string | undefined,
  source: "edit" | "restore",
  now: number,
): boolean {
  // Only a change can grow a note past the limit. An unchanged body that
  // arrived larger through sync can still have its title or tags edited.
  if (data.markdown !== undefined && data.markdown !== existing.markdown)
    assertNoteSize(data.markdown);
  const db = getSqlite();
  const contentChanged =
    data.title !== undefined ||
    data.markdown !== undefined ||
    data.tags !== undefined;

  const nextTitle = data.title ?? existing.title;
  const nextMarkdown = data.markdown ?? existing.markdown;
  const nextTags =
    data.tags !== undefined ? JSON.stringify(data.tags) : existing.tags;
  const nextNotebook = data.notebookId ?? existing.notebook_id;
  const differs =
    nextTitle !== existing.title ||
    nextMarkdown !== existing.markdown ||
    nextTags !== existing.tags ||
    nextNotebook !== existing.notebook_id;
  // A sync collision may advance the timestamp between status polls without
  // changing any local content. Rebase only that exact version. The SQL
  // guard below still rejects any intervening write, including another edit.
  const expected = expectedUpdatedAt
    ? Date.parse(expectedUpdatedAt)
    : existing.updated_at;
  const onlyBumped =
    source === "edit" &&
    existing.bumped_from === expected &&
    existing.updated_at === expected + 1;
  const start = existing.edit_window_start;
  // Editing intervals are local. Pulling a new note version or explicitly
  // restoring one always starts a fresh interval, even on a fast handoff.
  const snapshot =
    differs &&
    (source === "restore" ||
      start === null ||
      now < start ||
      now - start >= 5 * 60_000);
  if (snapshot) captureRevision(existing, source, now);
  const result = db
    .prepare(
      `UPDATE notes SET
       title = ?, markdown = ?, tags = ?, notebook_id = ?,
       updated_at = max(updated_at + 1, ?), dirty = 1, edit_window_start = ?, bumped_from = NULL,
       embedding_pending = CASE WHEN ? THEN 1 ELSE embedding_pending END
     WHERE id = ? AND deleted = 0 AND updated_at = ?`,
    )
    .run(
      nextTitle,
      nextMarkdown,
      nextTags,
      nextNotebook,
      now,
      source === "restore" ? null : snapshot ? now : start,
      contentChanged ? 1 : 0,
      existing.id,
      onlyBumped ? existing.updated_at : expected,
    );
  return result.changes > 0;
}

export async function updateNote(
  id: string,
  data: NoteFields,
  expectedUpdatedAt?: string,
  source: "edit" | "restore" = "edit",
): Promise<NoteDTO | "conflict" | null> {
  const db = getSqlite();
  const existing = db
    .prepare("SELECT * FROM notes WHERE id = ? AND deleted = 0")
    .get(id) as unknown as NoteRow | undefined;
  if (!existing) return null;

  db.exec("BEGIN IMMEDIATE");
  try {
    if (!writeNoteUpdate(existing, data, expectedUpdatedAt, source, Date.now())) {
      db.exec("ROLLBACK");
      return "conflict";
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  requestSync();
  if ((data.markdown ?? existing.markdown) !== existing.markdown)
    requestLinkIndex();
  return getNoteById(id);
}

export async function restoreRevision(
  id: string,
  revisionId: string,
  mode: "copy" | "replace",
  expectedUpdatedAt?: string,
) {
  const revision = getRevision(id, revisionId);
  if (!revision) return null;
  const data = {
    title: revision.title,
    markdown: revision.markdown,
    tags: parseTags(revision.tags),
    notebookId: revision.notebook_id,
  };
  if (mode === "copy") return createNote(data);
  if (!expectedUpdatedAt) return "conflict";
  return updateNote(id, data, expectedUpdatedAt, "restore");
}

export async function deleteNote(id: string): Promise<boolean> {
  // Soft delete: move the note to the trash (recoverable). The row is hidden
  // from normal reads but kept, and the sync engine stamps deletedAt on the
  // Atlas doc rather than removing it. Restore or permanent-delete from trash.
  const now = Date.now();
  const result = getSqlite()
    .prepare(
      "UPDATE notes SET deleted = 1, deleted_at = ?, dirty = 1, updated_at = max(updated_at + 1, ?) WHERE id = ? AND deleted = 0",
    )
    .run(now, now, id);

  if (result.changes === 0) return false;
  requestSync();
  return true;
}

export async function listTrash(): Promise<NoteDTO[]> {
  const rows = getSqlite()
    .prepare(
      "SELECT * FROM notes WHERE deleted = 1 AND purge_pending = 0 ORDER BY deleted_at DESC",
    )
    .all() as unknown as NoteRow[];
  return rows.map(rowToNote);
}

export async function restoreNote(id: string): Promise<NoteDTO | null> {
  // Always queue embedding work. The vector on Atlas may be missing, or left
  // from text changed just before Trash, and a pull clears the pending flag on
  // every device. The sync pass removes it if nothing is left to embed.
  const result = getSqlite()
    .prepare(
      "UPDATE notes SET deleted = 0, deleted_at = NULL, dirty = 1, embedding_pending = 1, updated_at = max(updated_at + 1, ?) WHERE id = ? AND deleted = 1 AND purge_pending = 0",
    )
    .run(Date.now(), id);

  if (result.changes === 0) return null;
  requestSync();
  return getNoteById(id);
}

export async function emptyTrash(): Promise<string[]> {
  // Mark every trashed note for permanent removal; the sync engine deletes the
  // Atlas docs and hard-deletes the local rows on the next tick. Return the
  // exact IDs marked, so clients never rely on a possibly stale Trash list.
  const rows = getSqlite()
    .prepare(
      "UPDATE notes SET purge_pending = 1, dirty = 1, updated_at = max(updated_at + 1, ?) WHERE deleted = 1 AND purge_pending = 0 RETURNING id",
    )
    .all(Date.now()) as unknown as Array<{ id: string }>;

  if (rows.length > 0) requestSync();
  return rows.map((row) => row.id);
}

export async function purgeNote(id: string): Promise<boolean> {
  // Permanent delete: mark for purge and let the sync engine remove the Atlas
  // doc and then hard-delete the local row. Only trashed notes can be purged.
  const result = getSqlite()
    .prepare(
      "UPDATE notes SET purge_pending = 1, dirty = 1, updated_at = max(updated_at + 1, ?) WHERE id = ? AND deleted = 1",
    )
    .run(Date.now(), id);

  if (result.changes === 0) return false;
  requestSync();
  return true;
}
