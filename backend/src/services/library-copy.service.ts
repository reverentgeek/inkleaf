// Copies an existing library into the standalone app's data folder. Nothing
// is written to the original database, and the copy takes its final name only
// once it has been checked and upgraded.
import { existsSync, linkSync, renameSync, rmSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { openStore } from "../db/sqlite.js";

/** A failure with a message for the user. It names no notes. */
export class LibraryCopyError extends Error {}

export interface LibraryCounts {
  notes: number;
  trashed: number;
  revisions: number;
}

// Present since the first SQLite store.
const REQUIRED_COLUMNS = [
  "id", "title", "markdown", "tags", "notebook_id", "created_at", "updated_at", "deleted", "dirty",
];
const SIDE_FILES = ["-wal", "-shm", "-journal"];
const ALL_PAGES = 2 ** 31 - 1;

function count(db: DatabaseSync): LibraryCounts {
  const one = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
  // Stores from before 1.7.0 have no history.
  const history = one("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'note_revisions'");
  return {
    notes: one("SELECT COUNT(*) AS c FROM notes WHERE deleted = 0"),
    trashed: one("SELECT COUNT(*) AS c FROM notes WHERE deleted <> 0"),
    revisions: history ? one("SELECT COUNT(*) AS c FROM note_revisions") : 0,
  };
}

const same = (a: LibraryCounts, b: LibraryCounts) =>
  a.notes === b.notes && a.trashed === b.trashed && a.revisions === b.revisions;

/** Whether there is no library at `path`, or one without notes, Trash included. */
export function isEmptyLibrary(path: string): boolean {
  if (!existsSync(path)) return true;
  // Closing also moves the write-ahead log into the file.
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get();
    return !table || !db.prepare("SELECT 1 FROM notes LIMIT 1").get();
  } finally {
    db.close();
  }
}

/** Refuses unless `destination` is missing or empty. Returns whether it exists. */
function checkDestination(destination: string): boolean {
  let empty = false;
  try {
    empty = isEmptyLibrary(destination);
  } catch {
    // Not readable as a library, so not ours to replace.
  }
  if (!empty) throw new LibraryCopyError("Inkleaf already has a library here.");
  return existsSync(destination);
}

export async function copyLibrary(source: string, destination: string): Promise<LibraryCounts> {
  checkDestination(destination);
  // SQLite would replay an old write-ahead log into the new library.
  if (SIDE_FILES.some((suffix) => existsSync(destination + suffix)))
    throw new LibraryCopyError(
      "Files from an earlier library are in Inkleaf's data folder. Move inkleaf.db-wal, inkleaf.db-shm and inkleaf.db-journal somewhere else, then try again.",
    );
  if (!existsSync(source)) throw new LibraryCopyError("That file is no longer there.");

  const partial = destination + ".partial";
  const discard = () => {
    for (const suffix of ["", ...SIDE_FILES]) rmSync(partial + suffix, { force: true });
  };
  discard();
  try {
    const expected = await snapshot(source, partial);
    const copy = openStore(partial);
    try {
      const problems = copy.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
      if (problems.length !== 1 || problems[0].integrity_check !== "ok")
        throw new LibraryCopyError("That library is damaged, so Inkleaf didn't use the copy.");
      if (!same(count(copy), expected))
        throw new LibraryCopyError("The copy didn't match the original, so Inkleaf didn't use it.");
    } finally {
      copy.close();
    }
    // Closing moves everything into the one file that gets the final name.
    if (existsSync(partial + "-wal"))
      throw new LibraryCopyError("The copy couldn't be completed. Try again.");
    // Look again: only an empty library may be replaced. Otherwise use a
    // link, which unlike a rename never replaces a file.
    if (checkDestination(destination)) renameSync(partial, destination);
    else linkSync(partial, destination);
    return expected;
  } finally {
    discard();
  }
}

/** Copies every page, including changes still in the write-ahead log. */
async function snapshot(source: string, partial: string): Promise<LibraryCounts> {
  let original: DatabaseSync | undefined;
  try {
    original = new DatabaseSync(source, { readOnly: true });
    original.exec("PRAGMA busy_timeout = 5000");
    // Counting and copying read one snapshot, even if a backend is writing.
    original.exec("BEGIN");
    const columns = new Set(
      (original.prepare("PRAGMA table_info(notes)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!REQUIRED_COLUMNS.every((name) => columns.has(name)))
      throw new LibraryCopyError("That file isn't an Inkleaf library.");
    const counts = count(original);
    await backup(original, partial, { rate: ALL_PAGES });
    return counts;
  } catch (error) {
    if (error instanceof LibraryCopyError) throw error;
    const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
    // SQLITE_NOTADB, SQLITE_CORRUPT, SQLITE_CANTOPEN and SQLITE_FULL.
    if (code === 26) throw new LibraryCopyError("That file isn't an Inkleaf library.");
    if (code === 11) throw new LibraryCopyError("That library is damaged, so Inkleaf couldn't copy it.");
    if (code === 14)
      throw new LibraryCopyError(
        "Inkleaf couldn't open that library. Copy it and any -wal and -shm files beside it to a folder you can change, then choose the copy.",
      );
    if (code === 13) throw new LibraryCopyError("There isn't enough disk space to copy the library.");
    throw error;
  } finally {
    original?.close();
  }
}
