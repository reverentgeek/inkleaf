import test from "node:test";
import type { Collection } from "mongodb";
import assert from "node:assert/strict";
import {
  ensureVectorIndex,
  VECTOR_INDEX,
  vectorIndexDefinition,
  validateEmbeddingDimensions,
} from "../src/db/search-indexes.js";

test("accepts embeddings matching the configured index dimensions", () => {
  assert.doesNotThrow(() => validateEmbeddingDimensions([0, 1, 2], 3));
});

test("rejects embeddings that would create a mixed or unusable vector index", () => {
  assert.throws(
    () => validateEmbeddingDimensions([0, 1], 3, "note alpha"),
    /note alpha has 2 dimensions; expected 3/,
  );
});

test("rejects non-numeric values even when the dimension matches", () => {
  assert.throws(
    () => validateEmbeddingDimensions([1, NaN, 3], 3),
    /finite numbers/,
  );
});

function fakeCollection(definition?: Record<string, unknown>) {
  const indexes = definition
    ? [{ name: VECTOR_INDEX, latestDefinition: definition }]
    : [];
  const calls: unknown[] = [];
  const collection = {
    listSearchIndexes: () => ({ toArray: async () => indexes }),
    createSearchIndex: async (value: unknown) => calls.push(value),
    updateSearchIndex: async (name: string, definition: unknown) =>
      calls.push({ name, definition }),
  } as unknown as Collection;
  return { collection, calls };
}

const vector = vectorIndexDefinition().fields[0];

test("creates a missing vector index with fields for filtered retrieval", async () => {
  const { collection, calls } = fakeCollection();
  await ensureVectorIndex(collection);
  assert.deepEqual(calls, [
    {
      name: VECTOR_INDEX,
      type: "vectorSearch",
      definition: {
        fields: [
          vector,
          { type: "filter", path: "updatedAt" },
          { type: "filter", path: "deletedAt" },
          { type: "filter", path: "tags" },
        ],
      },
    },
  ]);
});

test("upgrades in place preserving existing options, filters and field order", async () => {
  const original = {
    fields: [
      { type: "filter", path: "tags" },
      { ...vector, quantization: "scalar" },
      { type: "filter", path: "customField" },
    ],
    storedSource: { exclude: ["secret"] },
  };
  const { collection, calls } = fakeCollection(original);
  await ensureVectorIndex(collection);
  assert.deepEqual(calls, [
    {
      name: VECTOR_INDEX,
      definition: {
        ...original,
        fields: [
          ...original.fields,
          { type: "filter", path: "updatedAt" },
          { type: "filter", path: "deletedAt" },
        ],
      },
    },
  ]);
});

test("does not update a current index", async () => {
  const { collection, calls } = fakeCollection(vectorIndexDefinition());
  await ensureVectorIndex(collection);
  assert.equal(calls.length, 0);
});

test("rejects a dimension mismatch without changing the index", async () => {
  const { collection, calls } = fakeCollection({
    fields: [{ ...vector, numDimensions: Number(vector.numDimensions) + 1 }],
  });
  await assert.rejects(ensureVectorIndex(collection), /pnpm reembed/);
  assert.equal(calls.length, 0);
});

test("leaves incompatible index definitions intact", async () => {
  for (const fields of [[], [vector, { path: "tags", type: "vector" }]]) {
    const { collection, calls } = fakeCollection({ fields });
    await assert.rejects(ensureVectorIndex(collection), /incompatible/);
    assert.equal(calls.length, 0);
  }
});
