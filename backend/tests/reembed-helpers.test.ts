import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import {
  clearPreparedPendingFlags,
  runReembedPlan,
} from "../scripts/reembed-helpers.js";

test("clears only prepared versions that are still clean and unchanged", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE notes (id TEXT, updated_at INTEGER, dirty INTEGER, deleted INTEGER, embedding_pending INTEGER);
    INSERT INTO notes VALUES ('current',100,0,0,1), ('changed',201,0,0,1),
      ('offline',100,1,0,1), ('trash',100,0,1,1), ('not-prepared',100,0,0,1);`);
  const changed = clearPreparedPendingFlags(db, [
    { id: "current", updatedAt: 100 },
    { id: "changed", updatedAt: 200 },
    { id: "offline", updatedAt: 100 },
    { id: "trash", updatedAt: 100 },
  ]);
  assert.equal(changed, 1);
  assert.equal(
    db.prepare("SELECT id FROM notes WHERE embedding_pending = 0").get()?.id,
    "current",
  );
  db.close();
});

test("embedding preflight failure happens before dropping the existing index", async () => {
  const calls: string[] = [];
  await assert.rejects(
    runReembedPlan({
      keepIndex: false,
      currentDimensions: 1536,
      targetDimensions: 1024,
      prepare: async () => {
        calls.push("prepare");
        throw new Error("bad vector dimension");
      },
      drop: async () => {
        calls.push("drop");
      },
      write: async () => {
        calls.push("write");
      },
      create: async () => {
        calls.push("create");
      },
    }),
    /bad vector dimension/,
  );
  assert.deepEqual(calls, ["prepare"]);
});

test("--keep-index rejects incompatible configured dimensions", async () => {
  await assert.rejects(
    runReembedPlan({
      keepIndex: true,
      currentDimensions: 1536,
      targetDimensions: 1024,
      prepare: async () => [],
      drop: async () => {},
      write: async () => {},
      create: async () => {},
    }),
    /--keep-index cannot use/,
  );
});

test("failed writes do not recreate a mixed vector index", async () => {
  const calls: string[] = [];
  await assert.rejects(
    runReembedPlan({
      keepIndex: false,
      currentDimensions: 1536,
      targetDimensions: 1024,
      prepare: async () => {
        calls.push("prepare");
        return [1];
      },
      drop: async () => {
        calls.push("drop");
      },
      write: async () => {
        calls.push("write");
        throw new Error("changed");
      },
      create: async () => {
        calls.push("create");
      },
    }),
    /changed/,
  );
  assert.deepEqual(calls, ["prepare", "drop", "write"]);
});
