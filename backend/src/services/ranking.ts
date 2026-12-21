import type { SearchExplanation } from "../types/index.js";

type PipelineName = "text" | "vector";

type RankDetail = {
  inputPipelineName?: string;
  rank?: number;
};

type RankingWeights = {
  text: number;
  vector: number;
};

interface RankingExplanation {
  matchedBy: PipelineName[];
  explanation: SearchExplanation;
}

const RANK_CONSTANT = 60;
const SCORE_TOLERANCE = 1e-9;

/**
 * Explain the retrievers and reciprocal-rank contributions behind a fused score.
 * Raw Atlas scoreDetails metadata is intentionally reduced to this small shape.
 */
export function explainRanking(
  details: RankDetail[] | undefined,
  weights: RankingWeights,
  score: number,
): RankingExplanation {
  const ranks = new Map<PipelineName, number>();

  for (const detail of details ?? []) {
    const pipeline = detail.inputPipelineName;
    const rank = detail.rank;
    if (
      (pipeline === "text" || pipeline === "vector") &&
      typeof rank === "number" &&
      Number.isSafeInteger(rank) &&
      rank > 0 &&
      !ranks.has(pipeline)
    ) {
      ranks.set(pipeline, rank);
    }
  }

  const matchedBy = (["text", "vector"] as const).filter((pipeline) =>
    ranks.has(pipeline),
  );
  const explanations: RankingExplanation = {
    matchedBy,
    explanation: { engine: "hybrid" },
  };

  const validWeights =
    Number.isFinite(weights.text) &&
    weights.text >= 0 &&
    Number.isFinite(weights.vector) &&
    weights.vector >= 0;
  if (!validWeights || !Number.isFinite(score) || ranks.size === 0) {
    return explanations;
  }

  const contributions = matchedBy.map((pipeline) => {
    const rank = ranks.get(pipeline)!;
    const weight = weights[pipeline];
    return {
      pipeline,
      rank,
      weight,
      contribution: weight / (rank + RANK_CONSTANT),
    };
  });
  const sum = contributions.reduce(
    (total, entry) => total + entry.contribution,
    0,
  );
  if (Math.abs(sum - score) <= SCORE_TOLERANCE) {
    explanations.explanation.contributions = contributions;
  }
  return explanations;
}
