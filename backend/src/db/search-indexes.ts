// Shared Atlas Search / Vector Search index definitions and helpers, used by
// both scripts/create-indexes.ts and scripts/reembed.ts so the two never drift.
import {
  MongoServerError,
  type Collection,
  type Db,
  type Document,
} from "mongodb";
import { config } from "../config.js";

export const SEARCH_INDEX = "notes_search_index";
export const VECTOR_INDEX = "notes_vector_index";

export function validateEmbeddingDimensions(
  embedding: number[],
  expectedDimensions: number,
  context = "embedding",
): void {
  if (!Array.isArray(embedding) || !embedding.every(Number.isFinite)) {
    throw new Error(`${context} must be an array of finite numbers.`);
  }
  if (embedding.length !== expectedDimensions) {
    throw new Error(
      `${context} has ${embedding.length} dimensions; expected ${expectedDimensions}.`,
    );
  }
}

// Full-text Atlas Search index over title / markdown / tags.
export const searchIndexDefinition = {
  mappings: {
    dynamic: false,
    fields: {
      title: [
        { type: "string", analyzer: "lucene.standard" },
        {
          type: "autocomplete",
          tokenization: "edgeGram",
          minGrams: 2,
          maxGrams: 15,
        },
      ],
      markdown: {
        type: "string",
        analyzer: "lucene.standard",
      },
      tags: [{ type: "string", analyzer: "lucene.keyword" }, { type: "token" }],
    },
  },
};

// Vector Search index; dimensions follow the configured embedding provider.
export function vectorIndexDefinition() {
  return {
    fields: [
      {
        type: "vector",
        path: "embedding",
        numDimensions: config.embeddingDimensions,
        similarity: "cosine",
      },
      { type: "filter", path: "updatedAt" },
      { type: "filter", path: "deletedAt" },
      { type: "filter", path: "tags" },
    ],
  };
}

// Create or upgrade the vector index in place. Existing non-vector fields are
// retained; an embedding dimension change belongs to `pnpm reembed`.
export async function ensureVectorIndex<T extends Document>(
  collection: Collection<T>,
  db: Db,
): Promise<void> {
  const indexes = (await collection.listSearchIndexes().toArray()) as {
    name?: string;
    definition?: Record<string, unknown>;
    latestDefinition?: Record<string, unknown>;
  }[];
  const existing = indexes.find((index) => index.name === VECTOR_INDEX);
  const desired = vectorIndexDefinition();
  if (!existing) {
    await collection.createSearchIndex({
      name: VECTOR_INDEX,
      type: "vectorSearch",
      definition: desired,
    });
    console.log(`Creating Vector Search index '${VECTOR_INDEX}'...`);
    return;
  }

  const definition = (existing.latestDefinition ??
    existing.definition ??
    {}) as {
    fields?: Array<Record<string, unknown>>;
    [key: string]: unknown;
  };
  const fields = definition.fields ?? [];
  const oldVector = fields.find((field) => field.path === "embedding");
  if (
    oldVector?.type !== "vector" ||
    oldVector.similarity !== "cosine" ||
    typeof oldVector.numDimensions !== "number"
  ) {
    throw new Error(
      `Vector index '${VECTOR_INDEX}' has a missing or incompatible embedding field. Inspect the definition before upgrading.`,
    );
  }
  const dimensions = oldVector.numDimensions;
  if (dimensions !== config.embeddingDimensions) {
    throw new Error(
      `Vector index '${VECTOR_INDEX}' uses ${dimensions} dimensions, but the configured provider uses ${config.embeddingDimensions}. Run 'pnpm reembed' to change dimensions safely.`,
    );
  }

  const requiredFilters = desired.fields.filter(
    (field) => field.type === "filter",
  );
  const missingFilters = requiredFilters.filter((required) => {
    const present = fields.find((field) => field.path === required.path);
    if (present && present.type !== "filter") {
      throw new Error(
        `Vector index '${VECTOR_INDEX}' has an incompatible '${required.path}' field. Inspect it before upgrading.`,
      );
    }
    return !present;
  });
  if (missingFilters.length === 0) {
    console.log(`Vector Search index '${VECTOR_INDEX}' already current.`);
    return;
  }
  const mergedDefinition = {
    ...definition,
    fields: [...fields, ...missingFilters],
  };
  try {
    await collection.updateSearchIndex(VECTOR_INDEX, mergedDefinition);
  } catch (error) {
    // Atlas infers the existing index type. Atlas Local can interpret the
    // driver's untyped command as a text index update and require mappings.
    // Only retry that validation error, never permission or connection errors.
    if (
      !(error instanceof MongoServerError) ||
      error.code !== 2 ||
      !error.message.includes('"mappings" is required')
    )
      throw error;
    await db.command({
      updateSearchIndex: collection.collectionName,
      name: VECTOR_INDEX,
      type: "vectorSearch",
      definition: mergedDefinition,
    });
  }
  console.log(`Upgrading Vector Search index '${VECTOR_INDEX}' in place...`);
}

export async function hasSearchIndex<T extends Document>(
  collection: Collection<T>,
  name: string,
): Promise<boolean> {
  const indexes = await collection.listSearchIndexes().toArray();
  return indexes.some((i) => i.name === name);
}

// Create the full-text Search index if it's missing. Idempotent — a no-op when
// it already exists, so it's safe to call after other index operations.
export async function ensureSearchIndex<T extends Document>(
  collection: Collection<T>,
): Promise<void> {
  if (await hasSearchIndex(collection, SEARCH_INDEX)) {
    console.log(`Atlas Search index '${SEARCH_INDEX}' already present.`);
    return;
  }
  console.log(`Creating Atlas Search index '${SEARCH_INDEX}'...`);
  await collection.createSearchIndex({
    name: SEARCH_INDEX,
    definition: searchIndexDefinition,
  });
  console.log("  index creation started (builds in the background).");
}
