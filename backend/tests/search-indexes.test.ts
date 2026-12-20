import test from "node:test";
import assert from "node:assert/strict";
import { validateEmbeddingDimensions } from "../src/db/search-indexes.js";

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
