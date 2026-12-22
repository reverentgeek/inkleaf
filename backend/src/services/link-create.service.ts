// "Create and link": create a destination note and bind one link token in
// its source in a single SQLite transaction. The source edit goes through
// the same guarded write as a normal save (revision capture, monotonic
// version, dirty and embedding flags), and a receipt keyed by the client's
// operation ID commits with it, so a retry after a lost reply returns the
// committed IDs instead of creating a second note.
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { serializeNoteLink } from "@inkleaf/note-links";
import { getSqlite, rowToNote, type NoteRow } from "../db/sqlite.js";
import type { NoteDTO } from "../types/index.js";
import { assertNoteSize, writeNoteUpdate } from "./notes.service.js";
import { requestSync } from "./sync.service.js";
import {
  LinkIndexError,
  parseLinksForEdit,
  requestLinkIndex,
} from "./links.service.js";

export interface CreateLinkInput {
  operationId: string;
  expectedUpdatedAt: string;
  start: number;
  end: number;
  /** The token's exact source, `[[Title]]`, a bound or a malformed link. */
  expected: string;
  title: string;
  /** Label for the new link. Defaults to the title. */
  label?: string;
  /**
   * Only look up an earlier attempt with this operation ID; never create.
   * Automatic replays use it, so a request that never reached the server
   * can't create a note the author no longer links to. Not part of the
   * request hash.
   */
  replayOnly?: boolean;
}

export type CreateLinkResult =
  | {
      status: "created" | "replayed";
      source: NoteDTO | null;
      destination: NoteDTO | null;
      sourceId: string;
      destinationId: string;
      /** Version of the source written by the operation. */
      sourceUpdatedAt: string;
      /** The text that replaced the token. */
      replacement: string;
    }
  | { status: "not-found" }
  | { status: "not-committed" }
  | { status: "conflict"; reason: "version" | "token" }
  | { status: "operation-mismatch" }
  | { status: "not-a-link" }
  | { status: "too-large" };

// Receipts only need to outlive a retry. Keep a generous window.
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60_000;

interface ReceiptRow {
  operation_id: string;
  request_hash: string;
  source_id: string;
  destination_id: string;
  source_version: number;
}

function requestHash(sourceId: string, input: CreateLinkInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        sourceId,
        input.expectedUpdatedAt,
        input.start,
        input.end,
        input.expected,
        input.title,
        input.label ?? null,
      ]),
    )
    .digest("hex");
}

function noteRow(id: string): NoteRow | undefined {
  return getSqlite()
    .prepare("SELECT * FROM notes WHERE id = ?")
    .get(id) as unknown as NoteRow | undefined;
}

function activeNote(id: string): NoteDTO | null {
  const row = noteRow(id);
  return row && !row.deleted && !row.purge_pending ? rowToNote(row) : null;
}

function replay(receipt: ReceiptRow, hash: string, label: string): CreateLinkResult {
  if (receipt.request_hash !== hash) return { status: "operation-mismatch" };
  return {
    status: "replayed",
    source: activeNote(receipt.source_id),
    destination: activeNote(receipt.destination_id),
    sourceId: receipt.source_id,
    destinationId: receipt.destination_id,
    sourceUpdatedAt: new Date(receipt.source_version).toISOString(),
    replacement: serializeNoteLink(label, receipt.destination_id),
  };
}

function findReceipt(operationId: string): ReceiptRow | undefined {
  return getSqlite()
    .prepare("SELECT * FROM link_create_receipts WHERE operation_id = ?")
    .get(operationId) as unknown as ReceiptRow | undefined;
}

export async function createLinkedNote(
  sourceId: string,
  input: CreateLinkInput,
): Promise<CreateLinkResult> {
  const db = getSqlite();
  const hash = requestHash(sourceId, input);
  const title = input.title.trim();
  const label = (input.label ?? title).trim() || title;

  const earlier = findReceipt(input.operationId);
  if (earlier) return replay(earlier, hash, label);
  if (input.replayOnly) return { status: "not-committed" };

  const captured = noteRow(sourceId);
  if (!captured || captured.deleted || captured.purge_pending)
    return { status: "not-found" };
  const expected = Date.parse(input.expectedUpdatedAt);
  // Same rebase rule as a save: only an exact sync collision bump.
  const onlyBumped =
    captured.bumped_from === expected && captured.updated_at === expected + 1;
  if (captured.updated_at !== expected && !onlyBumped)
    return { status: "conflict", reason: "version" };
  if (captured.markdown.slice(input.start, input.end) !== input.expected)
    return { status: "conflict", reason: "token" };

  // The range must be exactly one link token of this body. Parse off the
  // main thread before taking the write lock.
  let parsed;
  try {
    parsed = await parseLinksForEdit(captured.markdown);
  } catch (error) {
    if (error instanceof LinkIndexError && error.code === "timeout")
      return { status: "too-large" };
    throw error;
  }
  const isToken =
    parsed.occurrences.some((o) => o.start === input.start && o.end === input.end) ||
    parsed.malformed.some((m) => m.start === input.start && m.end === input.end);
  if (!isToken) return { status: "not-a-link" };

  const destinationId = new ObjectId().toHexString();
  const replacement = serializeNoteLink(label, destinationId);
  const markdown =
    captured.markdown.slice(0, input.start) +
    replacement +
    captured.markdown.slice(input.end);
  const now = Date.now();
  // Refuse before the write lock; writeNoteUpdate checks again.
  assertNoteSize(markdown);

  db.exec("BEGIN IMMEDIATE");
  try {
    // An identical request may have committed while this one parsed.
    const concurrent = findReceipt(input.operationId);
    if (concurrent) {
      db.exec("ROLLBACK");
      return replay(concurrent, hash, label);
    }
    // The source must still be the parsed body at the observed version.
    const existing = noteRow(sourceId);
    if (
      !existing ||
      existing.deleted ||
      existing.purge_pending ||
      existing.updated_at !== captured.updated_at ||
      existing.markdown !== captured.markdown
    ) {
      db.exec("ROLLBACK");
      return existing && !existing.deleted && !existing.purge_pending
        ? { status: "conflict", reason: "version" }
        : { status: "not-found" };
    }
    db.prepare(
      `INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, dirty, embedding_pending)
       VALUES (?, ?, '', '[]', ?, ?, ?, 1, 0)`,
    ).run(destinationId, title, existing.notebook_id, now, now);
    if (
      !writeNoteUpdate(
        existing,
        { markdown },
        new Date(captured.updated_at).toISOString(),
        "edit",
        now,
      )
    ) {
      db.exec("ROLLBACK");
      return { status: "conflict", reason: "version" };
    }
    const written = (
      db.prepare("SELECT updated_at FROM notes WHERE id = ?").get(sourceId) as {
        updated_at: number;
      }
    ).updated_at;
    db.prepare(
      `INSERT INTO link_create_receipts
         (operation_id, request_hash, source_id, destination_id, source_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(input.operationId, hash, sourceId, destinationId, written, now);
    db.prepare("DELETE FROM link_create_receipts WHERE created_at < ?").run(
      now - RECEIPT_TTL_MS,
    );
    db.exec("COMMIT");
    requestSync();
    requestLinkIndex();
    return {
      status: "created",
      source: activeNote(sourceId),
      destination: activeNote(destinationId),
      sourceId,
      destinationId,
      sourceUpdatedAt: new Date(written).toISOString(),
      replacement,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Already rolled back.
    }
    throw error;
  }
}

export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(value);
}

