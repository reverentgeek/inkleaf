import assert from "node:assert/strict";
import test from "node:test";
import { explainRanking } from "../src/services/ranking.js";

const weights = { text: 1, vector: 2 };

test("explains a keyword-only fused score", () => {
  const result = explainRanking(
    [{ inputPipelineName: "text", rank: 1 }],
    weights,
    1 / 61,
  );

  assert.deepEqual(result.matchedBy, ["text"]);
  assert.deepEqual(result.explanation, {
    engine: "hybrid",
    contributions: [
      { pipeline: "text", rank: 1, weight: 1, contribution: 1 / 61 },
    ],
  });
});

test("explains a vector-only fused score", () => {
  const result = explainRanking(
    [{ inputPipelineName: "vector", rank: 2 }],
    weights,
    2 / 62,
  );

  assert.deepEqual(result.matchedBy, ["vector"]);
  assert.deepEqual(result.explanation.contributions, [
    { pipeline: "vector", rank: 2, weight: 2, contribution: 2 / 62 },
  ]);
});

test("adds both reciprocal-rank contributions for a fused hit", () => {
  const result = explainRanking(
    [
      { inputPipelineName: "text", rank: 3 },
      { inputPipelineName: "vector", rank: 1 },
    ],
    weights,
    1 / 63 + 2 / 61,
  );

  assert.deepEqual(result.matchedBy, ["text", "vector"]);
  assert.deepEqual(result.explanation.contributions, [
    { pipeline: "text", rank: 3, weight: 1, contribution: 1 / 63 },
    { pipeline: "vector", rank: 1, weight: 2, contribution: 2 / 61 },
  ]);
});

test("keeps badges but omits contributions when score or details are invalid", () => {
  const invalidDetails = explainRanking(
    [
      { inputPipelineName: "text", rank: 0 },
      { inputPipelineName: "text", rank: 1.5 },
      { inputPipelineName: "vector", rank: 4 },
      { inputPipelineName: "unknown", rank: 1 },
      { inputPipelineName: "text", rank: 2 },
    ],
    weights,
    0.5,
  );

  assert.deepEqual(invalidDetails.matchedBy, ["text", "vector"]);
  assert.deepEqual(invalidDetails.explanation, { engine: "hybrid" });

  const badWeights = explainRanking(
    [{ inputPipelineName: "text", rank: 1 }],
    { text: Number.NaN, vector: -1 },
    1 / 61,
  );
  assert.deepEqual(badWeights.matchedBy, ["text"]);
  assert.deepEqual(badWeights.explanation, { engine: "hybrid" });
});
