import { createHash } from "node:crypto";
import { getSqlite, parseTags, type NoteRow } from "../db/sqlite.js";

export type RevisionSource = "edit" | "sync" | "restore";
export interface RevisionRow {
  id: string;
  note_id: string;
  updated_at: number;
  captured_at: number;
  source: RevisionSource;
  title: string;
  markdown: string;
  tags: string;
  notebook_id: string;
  dirty: number;
}
export const REVISION_LIMIT = 50;

export function revisionId(
  row: Pick<
    NoteRow,
    "id" | "updated_at" | "title" | "markdown" | "tags" | "notebook_id"
  >,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.updated_at,
        row.title,
        row.markdown,
        parseTags(row.tags),
        row.notebook_id,
      ]),
    )
    .digest("hex");
}

export function captureRevision(
  row: NoteRow,
  source: RevisionSource,
  capturedAt = Date.now(),
): void {
  if (!row.title && !row.markdown && parseTags(row.tags).length === 0) return;
  const tags = parseTags(row.tags);
  const id = revisionId(row);
  getSqlite()
    .prepare(
      `INSERT OR IGNORE INTO note_revisions
    (id,note_id,updated_at,captured_at,source,title,markdown,tags,notebook_id,dirty)
    VALUES (?,?,?,?,?,?,?,?,?,1)`,
    )
    .run(
      id,
      row.id,
      row.updated_at,
      capturedAt,
      source,
      row.title,
      row.markdown,
      JSON.stringify(tags),
      row.notebook_id,
    );
  trimRevisions(row.id);
}

export function trimRevisions(noteId: string): void {
  getSqlite()
    .prepare(
      `DELETE FROM note_revisions WHERE note_id = ? AND id NOT IN
    (SELECT id FROM note_revisions WHERE note_id = ? ORDER BY updated_at DESC,id DESC LIMIT ?)`,
    )
    .run(noteId, noteId, REVISION_LIMIT);
}

export function listRevisions(noteId: string) {
  return getSqlite()
    .prepare(
      "SELECT id,updated_at,captured_at,source,title FROM note_revisions WHERE note_id=? ORDER BY updated_at DESC,id DESC",
    )
    .all(noteId) as unknown as Pick<
    RevisionRow,
    "id" | "updated_at" | "captured_at" | "source" | "title"
  >[];
}
export function getRevision(
  noteId: string,
  revisionId: string,
): RevisionRow | null {
  return (
    (getSqlite()
      .prepare(
        "SELECT r.* FROM note_revisions r JOIN notes n ON n.id=r.note_id WHERE r.note_id=? AND r.id=? AND n.deleted=0",
      )
      .get(noteId, revisionId) as unknown as RevisionRow | undefined) ?? null
  );
}

export function revisionSummary(
  r: Pick<
    RevisionRow,
    "id" | "updated_at" | "captured_at" | "source" | "title"
  >,
) {
  return {
    id: r.id,
    updatedAt: new Date(r.updated_at).toISOString(),
    capturedAt: new Date(r.captured_at).toISOString(),
    source: r.source,
    title: r.title,
  };
}
