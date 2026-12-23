import { ObjectId, type ClientSession, type Db } from "mongodb";
import { getSqlite, parseTags, type NoteRow } from "../db/sqlite.js";
import {
  revisionId,
  REVISION_LIMIT,
  trimRevisions,
  type RevisionRow,
} from "./revisions.service.js";

interface RemoteRevision {
  _id: string;
  noteId: ObjectId;
  updatedAt: Date;
  capturedAt: Date;
  source: RevisionRow["source"];
  title: string;
  markdown: string;
  tags: string[];
  notebookId: string;
}

const revisions = (db: Db) => db.collection<RemoteRevision>("note_revisions");
const order = { updatedAt: -1, _id: -1 } as const;
// With the 8 MiB note limit, even a parent and two full snapshots stay
// bounded. A long offline queue drains across successive sync cycles.
const BATCH_SIZE = 2;
const initialized = new WeakSet<Db>();
const retryIndexAt = new WeakMap<Db, number>();
const retryTransactionsAt = new WeakMap<Db, number>();

export function warnHistoryFailure(action: string, error: unknown) {
  // Driver errors can contain the user's note text or connection details.
  const code = (error as { code?: number } | null)?.code;
  console.warn(
    `Sync: history ${action} failed (code ${code ?? "unknown"}); will retry`,
  );
  return code;
}

export async function ensureRevisionIndex(db: Db) {
  if (initialized.has(db) || Date.now() < (retryIndexAt.get(db) ?? 0)) return;
  try {
    await revisions(db).createIndex({ noteId: 1, ...order });
    initialized.add(db);
  } catch (error) {
    // An existing collection is usable even without createIndex privileges.
    warnHistoryFailure("index setup", error);
    retryIndexAt.set(db, Date.now() + 60_000);
  }
}

// Snapshot the queue before awaiting the network. A newer local edit must never
// be acknowledged by a write that only covered its predecessor.
export function pendingRevisions(noteId: string): string[] {
  return (
    getSqlite()
      .prepare(
        "SELECT id FROM note_revisions WHERE note_id = ? AND dirty = 1 ORDER BY updated_at DESC, id DESC",
      )
      .all(noteId) as { id: string }[]
  ).map(({ id }) => id);
}

type WriteNote = (
  session?: ClientSession,
  historyVersion?: string,
) => Promise<boolean>;

// The note is the serialization point for competing changes to its history.
// If its version guard fails, no revisions are written. A concurrent purge
// and a history-only upload cannot leave orphaned documents behind.
export async function writeWithRevisions(
  db: Db,
  row: Pick<NoteRow, "id" | "updated_at" | "purge_pending">,
  pending: string[],
  write: WriteNote,
): Promise<boolean | null> {
  // false means the parent has changed. null means history is unavailable
  // and the caller may attempt the same conditional note write on its own.
  if (Date.now() < (retryTransactionsAt.get(db) ?? 0)) return null;
  const ids = pending.slice(0, BATCH_SIZE);
  const noteId = new ObjectId(row.id);
  const sqlite = getSqlite();
  const read = sqlite.prepare(
    "SELECT * FROM note_revisions WHERE note_id = ? AND id = ?",
  );
  let committed: boolean;
  try {
    const history = revisions(db);
    committed = await db.client.withSession((session) =>
      session.withTransaction(
        async () => {
          const token = new ObjectId().toHexString();
          if (!(await write(session, token))) return false;
          if (row.purge_pending) {
            await history.deleteMany({ noteId }, { session });
            return true;
          }

          // Read and send one body at a time. Fifty large notes can exceed the
          // driver's message limit and needlessly inflate the server's heap.
          for (const id of ids) {
            const r = read.get(row.id, id) as unknown as
              RevisionRow | undefined;
            if (!r) continue; // superseded locally by the retention limit
            await history.updateOne(
              { _id: id, noteId },
              {
                $setOnInsert: {
                  source: r.source,
                  updatedAt: new Date(r.updated_at),
                  capturedAt: new Date(r.captured_at),
                  title: r.title,
                  markdown: r.markdown,
                  tags: parseTags(r.tags),
                  notebookId: r.notebook_id,
                },
              },
              { upsert: true, session },
            );
          }
          const expired = await history
            .find({ noteId }, { projection: { _id: 1 }, session })
            .sort(order)
            .skip(REVISION_LIMIT)
            .toArray();
          if (expired.length) {
            await history.deleteMany(
              { noteId, _id: { $in: expired.map((r) => r._id) } },
              { session },
            );
          }
          return true;
        },
        { timeoutMS: 20_000 },
      ),
    );
  } catch (error) {
    // IllegalOperation on standalone mongod. Avoid repeating a failing
    // transaction for every note, but probe again if deployment changes.
    if (warnHistoryFailure("upload", error) === 20) {
      retryTransactionsAt.set(db, Date.now() + 60_000);
    }
    return null;
  }
  if (committed) {
    const ack = sqlite.prepare(
      "UPDATE note_revisions SET dirty = 0 WHERE note_id = ? AND id = ?",
    );
    for (const id of ids) ack.run(row.id, id);
  }
  return committed;
}

// A conflict or a legacy client can leave new snapshots without a dirty
// note. Publish those without touching the winning content or updatedAt.
export async function pushPendingRevisions(db: Db) {
  const sqlite = getSqlite();
  const rows = sqlite
    .prepare(
      `SELECT n.id, n.updated_at, n.purge_pending FROM notes n WHERE n.dirty = 0 AND
    EXISTS (SELECT 1 FROM note_revisions r WHERE r.note_id = n.id AND r.dirty = 1)`,
    )
    .all() as unknown as Pick<NoteRow, "id" | "updated_at" | "purge_pending">[];
  for (const row of rows) {
    await writeWithRevisions(
      db,
      row,
      pendingRevisions(row.id),
      async (session, historyVersion) => {
        const result = await db
          .collection("notes")
          .updateOne(
            { _id: new ObjectId(row.id), updatedAt: new Date(row.updated_at) },
            { $set: { historyVersion } },
            { session },
          );
        return result.matchedCount === 1;
      },
    );
  }
}

function validRevision(r: RemoteRevision, id: string): boolean {
  if (
    !(r.updatedAt instanceof Date) ||
    !Number.isFinite(r.updatedAt.getTime()) ||
    !(r.capturedAt instanceof Date) ||
    !Number.isFinite(r.capturedAt.getTime()) ||
    !["edit", "sync", "restore"].includes(r.source) ||
    typeof r.title !== "string" ||
    typeof r.markdown !== "string" ||
    typeof r.notebookId !== "string" ||
    !Array.isArray(r.tags) ||
    !r.tags.every((tag) => typeof tag === "string") ||
    r._id !==
      revisionId({
        id,
        updated_at: r.updatedAt.getTime(),
        title: r.title,
        markdown: r.markdown,
        tags: JSON.stringify(r.tags),
        notebook_id: r.notebookId,
      })
  )
    return false;
  return true;
}

// The token travels in the existing projection of note heads. Unchanged
// histories cost no extra reads. Never hold a SQLite transaction over I/O.
export async function pullRevisions(db: Db, noteId: ObjectId, token: string) {
  const sqlite = getSqlite();
  const id = noteId.toHexString();
  const local = sqlite
    .prepare("SELECT history_version FROM notes WHERE id = ?")
    .get(id);
  if (!local || local.history_version === token) return 0;
  const known = (
    sqlite
      .prepare("SELECT id FROM note_revisions WHERE note_id = ?")
      .all(id) as { id: string }[]
  ).map((r) => r.id);
  const insert = sqlite.prepare(`INSERT OR IGNORE INTO note_revisions
    (id, note_id, updated_at, captured_at, source, title, markdown, tags, notebook_id, dirty)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`);
  let applied = 0;
  for await (const r of revisions(db)
    .find({ noteId, _id: { $nin: known } })
    .sort(order)
    .limit(REVISION_LIMIT)) {
    if (!validRevision(r, id)) {
      console.warn("Sync: skipped malformed revision for note", id);
      continue;
    }
    applied += Number(
      insert.run(
        r._id,
        id,
        r.updatedAt.getTime(),
        r.capturedAt.getTime(),
        r.source,
        r.title,
        r.markdown,
        JSON.stringify(r.tags),
        r.notebookId,
      ).changes,
    );
    trimRevisions(id);
  }
  sqlite
    .prepare("UPDATE notes SET history_version = ? WHERE id = ?")
    .run(token, id);
  return applied;
}
