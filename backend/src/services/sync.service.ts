// Background sync engine: pushes local SQLite changes to MongoDB Atlas and
// pulls remote changes down, with last-write-wins conflict resolution keyed
// on updatedAt. Runs on an interval and immediately (debounced) after every
// local write. All Atlas connectivity awareness lives here — the rest of the
// app just asks isOnline().
import {
  ObjectId,
  type ClientSession,
  type Collection,
  type Db,
} from "mongodb";
import { logError } from "../log.js";
import { config } from "../config.js";
import { connectToDatabase } from "../db/connection.js";
import {
  getSqlite,
  getSyncState,
  parseTags,
  setSyncState,
  type NoteRow,
} from "../db/sqlite.js";
import { captureRevision } from "./revisions.service.js";
import {
  ensureRevisionIndex,
  pendingRevisions,
  pullRevisions,
  pushPendingRevisions,
  writeWithRevisions,
  warnHistoryFailure,
} from "./revision-sync.service.js";
import { generateEmbedding, prepareTextForEmbedding } from "./embeddings.js";
import { requestLinkIndex } from "./links.service.js";
import type { Note, SyncStatus } from "../types/index.js";

let online = false;
let syncing = false;
let lastSyncAt: Date | null = null;
let lastError: string | null = null;
// Notify open editors of both incoming changes and local timestamp-only bumps.
let revision = 0;
let backoffMs = 0;
let nextAttemptAt = 0;
let debounceTimer: NodeJS.Timeout | undefined;

export function isOnline(): boolean {
  return online;
}

export function getSyncStatus(): SyncStatus {
  const sqlite = getSqlite();
  const pendingPush = (
    sqlite
      .prepare(
        "SELECT COUNT(*) AS c FROM notes WHERE dirty = 1 OR EXISTS (SELECT 1 FROM note_revisions WHERE note_id = notes.id AND dirty = 1)",
      )
      .get() as {
      c: number;
    }
  ).c;
  const pendingEmbeddings = (
    sqlite
      .prepare(
        "SELECT COUNT(*) AS c FROM notes WHERE embedding_pending = 1 AND deleted = 0",
      )
      .get() as { c: number }
  ).c;

  return {
    configured: !!config.mongodbUri,
    online,
    syncing,
    lastSyncAt: lastSyncAt?.toISOString() ?? null,
    lastError,
    pendingPush,
    pendingEmbeddings,
    revision,
  };
}

export function startSyncLoop(): void {
  const storedLastSync = getSyncState("last_sync_at");
  if (storedLastSync) lastSyncAt = new Date(Number(storedLastSync));

  setInterval(() => void tick(), config.syncIntervalMs);
  void tick(true);
}

// Nudge the engine shortly after a local write (debounced so a burst of
// keystroke-driven updates coalesces into one sync).
export function requestSync(): void {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => void tick(true), 2000).unref();
}

// Run a sync cycle immediately (used by POST /api/sync/now).
export async function syncNow(): Promise<void> {
  await tick(true);
}

async function tick(force = false): Promise<void> {
  if (syncing) return;
  if (!force && Date.now() < nextAttemptAt) return; // backing off while offline
  syncing = true;

  try {
    const db = await connectToDatabase();
    await db.command({ ping: 1 });
    online = true;
    backoffMs = 0;
    nextAttemptAt = 0;

    ensureRemoteIdentity();

    const collection = db.collection<Note>("notes");
    await pushDirtyNotes(collection, db);
    const applied = await pullRemoteChanges(collection, db);
    if (applied > 0) revision++;
    await ensureRevisionIndex(db);
    await pushPendingRevisions(db);
    await pushPendingEmbeddings(collection);

    lastSyncAt = new Date();
    setSyncState("last_sync_at", String(lastSyncAt.getTime()));
    lastError = null;
  } catch (err) {
    online = false;
    const message = err instanceof Error ? err.message : String(err);
    // Offline retries fail the same way each time, so log only a new reason.
    if (message !== lastError && config.mongodbUri) logError("Sync failed:", err);
    lastError = message;
    backoffMs = Math.min(
      backoffMs ? backoffMs * 2 : config.syncIntervalMs,
      60_000,
    );
    nextAttemptAt = Date.now() + backoffMs;
  } finally {
    syncing = false;
  }
}

// Identity of the remote this local store last synced with (credentials
// redacted). If the connection string or db name changes, the pull-phase
// reconciliation would otherwise read an empty/new remote as "everything was
// deleted remotely" and wipe the local store. Instead, detect the change and
// re-seed: mark every row dirty (full re-push) so the new remote's contents
// merge in via last-write-wins.
function remoteIdentity(): string {
  return `${config.mongodbUri.replace(/\/\/[^@/]*@/, "//")}#${config.dbName}`;
}

function ensureRemoteIdentity(): void {
  const current = remoteIdentity();
  const stored = getSyncState("remote_identity");
  if (stored === current) return;

  const sqlite = getSqlite();
  const { c } = sqlite.prepare("SELECT COUNT(*) AS c FROM notes").get() as {
    c: number;
  };

  // Treat a missing identity (first run with existing data) the same as a
  // changed one — a one-time full re-push is harmless and always safe.
  if (c > 0) {
    console.log(
      `Sync: ${stored ? "remote changed" : "first sync"}; re-pushing ${c} local notes`,
    );
    sqlite.exec(`
      UPDATE notes SET dirty = 1, embedding_pending = (deleted = 0),
        history_version = NULL, synced_version = NULL;
      UPDATE note_revisions SET dirty = 1;
    `);
  }
  setSyncState("remote_identity", current);
}

function contentChanged(a: NoteRow, b: NoteRow) {
  return (
    a.title !== b.title ||
    a.markdown !== b.markdown ||
    a.tags !== b.tags ||
    a.notebook_id !== b.notebook_id
  );
}

/** Whether a remote note's vector describes other text than the row's. */
function embeddedTextChanged(remote: Partial<Note>, row: NoteRow): boolean {
  return (
    remote.title !== row.title ||
    remote.markdown !== row.markdown ||
    JSON.stringify(remote.tags) !== JSON.stringify(parseTags(row.tags))
  );
}

export async function pushDirtyNotes(
  collection: Collection<Note>,
  db?: Db,
): Promise<void> {
  const sqlite = getSqlite();
  const rows = sqlite
    .prepare("SELECT * FROM notes WHERE dirty = 1")
    .all() as unknown as NoteRow[];

  for (const row of rows) {
    const _id = new ObjectId(row.id);
    try {
      const remote = await collection.findOne(
        { _id },
        { projection: { updatedAt: 1 } },
      );
      if (remote && remote.updatedAt.getTime() > row.updated_at) {
        // A newer remote edit or restore also wins over a stale delete.
        sqlite
          .prepare(
            "UPDATE notes SET dirty = 0, embedding_pending = 0, purge_pending = 0 WHERE id = ? AND updated_at = ?",
          )
          .run(row.id, row.updated_at);
        continue;
      }

      // Compare against the version we read. If another device changed the
      // document in the meantime, retry next cycle instead of overwriting it.
      const version = remote
        ? { _id, updatedAt: remote.updatedAt }
        : { _id, updatedAt: { $exists: false } };
      const unseen =
        !!remote && remote.updatedAt.getTime() !== row.synced_version;
      // Only a queued embedding or an unseen version can mean that the text
      // differs, so other pushes, such as moving to Trash, skip this read.
      let dropEmbedding = false;
      if (remote && !row.purge_pending && (unseen || row.embedding_pending)) {
        const prior = await collection.findOne(version, {
          projection: { embedding: 0 },
        });
        if (!prior) continue;
        // This device may have no provider key, and Trash is never embedded,
        // so don't count on a new vector to replace the outdated one.
        dropEmbedding = embeddedTextChanged(prior, row);
        // A different device may have pushed an edit we never pulled. Save
        // that version too, before replacing it with our newer offline work.
        if (
          unseen &&
          typeof prior.title === "string" &&
          typeof prior.markdown === "string" &&
          Array.isArray(prior.tags)
        ) {
          const previous: NoteRow = {
            ...row,
            title: prior.title,
            markdown: prior.markdown,
            tags: JSON.stringify(
              prior.tags.filter((tag) => typeof tag === "string"),
            ),
            notebook_id:
              typeof prior.notebookId === "string"
                ? prior.notebookId
                : "default",
            updated_at: prior.updatedAt.getTime(),
          };
          if (contentChanged(previous, row)) {
            captureRevision(previous, "sync");
            // Equal timestamps would otherwise leave the other device unable
            // to see which version won. Advance our guarded write once.
            if (row.updated_at === previous.updated_at) {
              const bump = sqlite
                .prepare(
                  "UPDATE notes SET bumped_from = updated_at, updated_at = updated_at + 1 WHERE id = ? AND updated_at = ?",
                )
                .run(row.id, row.updated_at);
              if (!bump.changes) continue;
              row.updated_at++;
              revision++;
            }
          }
        }
      }

      const ids = pendingRevisions(row.id);
      const write = async (
        session?: ClientSession,
        historyVersion?: string,
      ) => {
        if (row.purge_pending) {
          if (!remote)
            return !(await collection.findOne(
              { _id },
              { session, projection: { _id: 1 } },
            ));
          return (
            (await collection.deleteOne(version, { session })).deletedCount ===
            1
          );
        }
        // Trash can be the first push. Keep recoverable fields and preserve
        // Atlas-only fields such as prior history tokens and an embedding
        // that still matches the text.
        const result = await collection.updateOne(
          version,
          {
            $set: {
              title: row.title,
              markdown: row.markdown,
              tags: parseTags(row.tags),
              notebookId: row.notebook_id,
              createdAt: new Date(row.created_at),
              updatedAt: new Date(row.updated_at),
              deletedAt: row.deleted
                ? new Date(row.deleted_at ?? row.updated_at)
                : null,
              // A note-only fallback did not publish its previous version.
              // Let other devices capture their own copy on pull.
              ...(!ids.length || historyVersion
                ? { historyManagedAt: new Date(row.updated_at) }
                : {}),
              ...(historyVersion ? { historyVersion } : {}),
            },
            ...(dropEmbedding ? { $unset: { embedding: "" } } : {}),
          },
          { upsert: !remote, session },
        );
        return !!(result.matchedCount || result.upsertedCount);
      };
      if (db && (row.purge_pending || ids.length)) {
        const committed = await writeWithRevisions(db, row, ids, write);
        // A version mismatch is final for this cycle. Only a failed history
        // transaction may fall back to the same guarded parent write.
        if (committed === false) continue;
        if (committed === null) {
          if (!(await write())) continue;
          if (row.purge_pending) {
            // Standalone servers cannot purge both collections atomically.
            // Retain the hidden purge marker until cleanup succeeds.
            await db.collection("note_revisions").deleteMany({ noteId: _id });
          }
        }
      } else if (!(await write())) continue;

      if (row.purge_pending) {
        sqlite
          .prepare(
            "DELETE FROM notes WHERE id = ? AND purge_pending = 1 AND updated_at = ?",
          )
          .run(row.id, row.updated_at);
      } else {
        // Remember our own pushed version even if a local edit raced it.
        sqlite
          .prepare(
            `UPDATE notes SET synced_version = ?,
          dirty = CASE WHEN updated_at = ? THEN 0 ELSE dirty END WHERE id = ?`,
          )
          .run(row.updated_at, row.updated_at, row.id);
      }
    } catch (err) {
      // Leave the row dirty; it will be retried next tick.
      logError(`Sync: push failed for note ${row.id}:`, err);
    }
  }
}

export async function pushPendingEmbeddings(
  collection: Collection<Note>,
  embed: typeof generateEmbedding = generateEmbedding,
): Promise<void> {
  const sqlite = getSqlite();
  // Only embed notes whose content has already been pushed (dirty = 0).
  const rows = sqlite
    .prepare(
      "SELECT * FROM notes WHERE embedding_pending = 1 AND deleted = 0 AND dirty = 0",
    )
    .all() as unknown as NoteRow[];

  const stillPending = sqlite.prepare(
    "SELECT 1 FROM notes WHERE id = ? AND updated_at = ? AND dirty = 0 AND deleted = 0 AND embedding_pending = 1",
  );

  for (const row of rows) {
    try {
      // Confirm Atlas still has this exact active version before spending on
      // inference. Keep pending work intact when the remote is absent, stale,
      // trashed, or has an unusable version timestamp.
      const remote = await collection.findOne(
        { _id: new ObjectId(row.id) },
        { projection: { updatedAt: 1, deletedAt: 1 } },
      );
      if (
        !(remote?.updatedAt instanceof Date) ||
        remote.updatedAt.getTime() !== row.updated_at ||
        remote.deletedAt != null ||
        !stillPending.get(row.id, row.updated_at)
      )
        continue;

      const text = prepareTextForEmbedding(
        row.title,
        row.markdown,
        parseTags(row.tags),
      );
      // With no text left, an old vector would still match old content.
      const blank = !text.trim();
      const embedding = blank ? null : await embed(text);
      if (embedding || blank) {
        if (!stillPending.get(row.id, row.updated_at)) continue;
        const result = await collection.updateOne(
          {
            _id: new ObjectId(row.id),
            updatedAt: new Date(row.updated_at),
            deletedAt: null,
          },
          embedding ? { $set: { embedding } } : { $unset: { embedding: "" } },
        );
        if (result.matchedCount === 0) continue;
      }
      // Clear the flag even when embedding is null (no provider key) so we
      // don't retry forever; on thrown errors it stays set and retries. The
      // push already removed any vector of earlier text.
      sqlite
        .prepare(
          "UPDATE notes SET embedding_pending = 0 WHERE id = ? AND updated_at = ? AND dirty = 0 AND deleted = 0",
        )
        .run(row.id, row.updated_at);
    } catch (err) {
      logError(`Sync: embedding failed for note ${row.id}:`, err);
    }
  }
}

// Returns the number of local rows actually changed (upserts + deletes).
export async function pullRemoteChanges(
  collection: Collection<Note>,
  db?: Db,
): Promise<number> {
  const sqlite = getSqlite();

  // Scan IDs and versions so delayed writes from offline devices and
  // backdated reseeds are detected without downloading unchanged note bodies.
  const remoteHeads = await collection
    .find({}, { projection: { _id: 1, updatedAt: 1, historyVersion: 1 } })
    .toArray();
  const remoteIds = new Set(remoteHeads.map((d) => d._id.toHexString()));

  const localRows = sqlite
    .prepare("SELECT id, updated_at, dirty, history_version FROM notes")
    .all() as unknown as Pick<
    NoteRow,
    "id" | "updated_at" | "dirty" | "history_version"
  >[];
  const localById = new Map(localRows.map((r) => [r.id, r]));
  const candidates = remoteHeads.filter((head) => {
    const local = localById.get(head._id.toHexString());
    return !local || new Date(head.updatedAt).getTime() > local.updated_at;
  });
  const pulled = candidates.length
    ? await collection
        .find(
          { _id: { $in: candidates.map((d) => d._id) } },
          { projection: { embedding: 0 } },
        )
        .toArray()
    : [];

  // Local rows that vanished remotely were *permanently* deleted on the server
  // (soft-deleted notes still exist in Atlas, carrying a deletedAt marker), so
  // hard-delete them locally. Dirty rows are skipped — local changes awaiting push.
  let applied = 0;

  const deleteStmt = sqlite.prepare(
    "DELETE FROM notes WHERE id = ? AND dirty = 0",
  );
  for (const row of localRows) {
    if (!row.dirty && !remoteIds.has(row.id)) {
      applied += Number(deleteStmt.run(row.id).changes);
    }
  }

  const upsertStmt = sqlite.prepare(
    `INSERT INTO notes (id, title, markdown, tags, notebook_id, created_at, updated_at, deleted, deleted_at, dirty, purge_pending, embedding_pending, synced_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       markdown = excluded.markdown,
       tags = excluded.tags,
       notebook_id = excluded.notebook_id,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       synced_version = excluded.updated_at,
       bumped_from = NULL,
       edit_window_start = NULL,
       deleted = excluded.deleted,
       deleted_at = excluded.deleted_at,
       dirty = 0, purge_pending = 0, embedding_pending = 0
     WHERE notes.dirty = 0 AND excluded.updated_at > notes.updated_at`,
  );

  // The network read above may have overlapped a local edit. Check the
  // actual row again at write time, including legacy marker-only trash.
  const currentRow = sqlite.prepare("SELECT * FROM notes WHERE id = ?");
  for (const doc of pulled) {
    const id = doc._id.toHexString();
    const remoteUpdated = new Date(doc.updatedAt).getTime();
    const deletedAtMs = doc.deletedAt
      ? new Date(doc.deletedAt).getTime()
      : null;
    if (
      !Number.isFinite(remoteUpdated) ||
      (deletedAtMs !== null && !Number.isFinite(deletedAtMs))
    )
      continue;

    const createdAt = new Date(doc.createdAt).getTime();
    const incomplete =
      typeof doc.title !== "string" ||
      typeof doc.markdown !== "string" ||
      !Number.isFinite(createdAt) ||
      !Array.isArray(doc.tags);
    if (incomplete) {
      // Older clients wrote markers without note bodies. Never overwrite a
      // recoverable local copy with blanks or invent content on a new device.
      if (deletedAtMs === null) continue;
      const local = currentRow.get(id) as unknown as NoteRow | undefined;
      if (!local || local.dirty || local.updated_at >= remoteUpdated) continue;
      applied += Number(
        sqlite
          .prepare(
            "UPDATE notes SET deleted = 1, deleted_at = ?, updated_at = ?, dirty = 1 WHERE id = ?",
          )
          .run(deletedAtMs, remoteUpdated, id).changes,
      );
      continue;
    }

    const tags = JSON.stringify(
      doc.tags.filter((tag) => typeof tag === "string"),
    );
    const notebook =
      typeof doc.notebookId === "string" ? doc.notebookId : "default";
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const local = currentRow.get(id) as unknown as NoteRow | undefined;
      const changed = upsertStmt.run(
        id,
        doc.title,
        doc.markdown,
        tags,
        notebook,
        createdAt,
        remoteUpdated,
        deletedAtMs === null ? 0 : 1,
        deletedAtMs,
        remoteUpdated,
      ).changes;
      // Updated peers already snapshot the start of an editing interval.
      // Don't let a passive second device turn each autosave into history.
      // A losing local edit or an older client still needs a snapshot here.
      if (
        changed &&
        local &&
        (local.synced_version !== local.updated_at ||
          !(doc.historyManagedAt instanceof Date) ||
          doc.historyManagedAt.getTime() !== remoteUpdated) &&
        contentChanged(local, {
          ...local,
          title: doc.title,
          markdown: doc.markdown,
          tags,
          notebook_id: notebook,
        })
      ) {
        captureRevision(local, "sync");
      }
      sqlite.exec("COMMIT");
      applied += Number(changed);
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  // Pulled inserts and bodies were queued by SQLite triggers. Index them
  // in the background; removals already cascaded.
  if (applied > 0) requestLinkIndex();

  if (db) {
    for (const head of remoteHeads) {
      if (
        typeof head.historyVersion === "string" &&
        localById.get(head._id.toHexString())?.history_version !==
          head.historyVersion
      ) {
        try {
          applied += await pullRevisions(db, head._id, head.historyVersion);
        } catch (error) {
          // Leave the local token unchanged so this history can retry.
          warnHistoryFailure("download", error);
        }
      }
    }
  }
  return applied;
}
