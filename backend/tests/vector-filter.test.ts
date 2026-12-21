import assert from "node:assert/strict";
import { test } from "node:test";
import { vectorNoteFilter } from "../src/services/search-filter.js";

const activeNotes = {
  $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
};
const from = new Date("2025-04-01T00:00:00Z");
const before = new Date("2025-04-02T00:00:00Z");

test("vector prefilter applies active and calendar bounds without a tag lookup", async () => {
  const unexpectedLookup = async () => assert.fail("No tags were requested");
  assert.deepEqual(
    await vectorNoteFilter([], undefined, unexpectedLookup),
    activeNotes,
  );
  assert.deepEqual(
    await vectorNoteFilter(undefined, { from, before }, unexpectedLookup),
    { ...activeNotes, updatedAt: { $gte: from, $lt: before } },
  );
});

test("vector tag lookup expands literal descendants and rejects unrelated co-tags", async () => {
  const filter = await vectorNoteFilter(
    ["garden.a", "tree", "unused"],
    { before },
    async (active) => {
      assert.equal(active.deletedAt, null);
      assert.deepEqual(active.updatedAt, { $lt: before });
      assert.ok(active.tags?.$in.some((re) => re.test("tree/fruit")));
      return [
        "garden.a",
        "garden.a/spring",
        "gardenXa",
        "garden.apple",
        "other",
        "tree/fruit/apple",
        "tree/fruit/apple",
        null,
      ];
    },
  );
  assert.deepEqual(filter, {
    ...activeNotes,
    updatedAt: { $lt: before },
    tags: {
      $in: [
        "garden.a",
        "tree",
        "unused",
        "garden.a/spring",
        "tree/fruit/apple",
      ],
    },
  });
});
