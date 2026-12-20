// Re-embed every note with the currently configured embedding provider and,
// when the vector dimensions change (e.g. switching OpenAI 1536 <-> Voyage
// 1024), rebuild the Atlas vector index to match. Run this after changing
// EMBEDDING_PROVIDER / EMBEDDING_MODEL in .env.
//
//   pnpm reembed            # rebuild index if needed, then re-embed all notes
//   pnpm reembed --keep-index   # re-embed only, never touch the vector index
//
// Safe to run repeatedly; re-embedding is idempotent. Stop the backend first so
// the sync engine doesn't race this script writing the same docs.
import { MongoClient, type Collection } from "mongodb";
import { config } from "../src/config.js";
import {
  generateEmbedding,
  prepareTextForEmbedding,
} from "../src/services/embeddings.js";
import { getSqlite, closeSqlite } from "../src/db/sqlite.js";
import {
  VECTOR_INDEX,
  vectorIndexDefinition,
  ensureSearchIndex,
  validateEmbeddingDimensions,
} from "../src/db/search-indexes.js";
import type { Note } from "../src/types/index.js";
import {
  clearPreparedPendingFlags,
  runReembedPlan,
  type EmbeddedNoteVersion,
} from "./reembed-helpers.js";

const keepIndex = process.argv.includes("--keep-index");

// API key check for the configured provider.
const keyConfigured =
  config.embeddingProvider === "voyage"
    ? Boolean(config.voyageApiKey)
    : Boolean(config.openaiApiKey);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Current numDimensions of the vector index, or null if the index is absent.
async function existingIndexDimensions(
  collection: Collection<Note>,
): Promise<number | null> {
  const indexes = (await collection.listSearchIndexes().toArray()) as {
    name?: string;
    latestDefinition?: { fields?: { path?: string; numDimensions?: number }[] };
  }[];
  const idx = indexes.find((i) => i.name === VECTOR_INDEX);
  if (!idx) return null;
  const fields = idx.latestDefinition?.fields;
  const vec = fields?.find((f) => f.path === "embedding");
  return vec?.numDimensions ?? null;
}

async function dropVectorIndex(collection: Collection<Note>): Promise<void> {
  console.log(`Dropping vector index '${VECTOR_INDEX}'...`);
  await collection.dropSearchIndex(VECTOR_INDEX);
  // Drops are asynchronous in Atlas — wait until it's actually gone so the
  // recreate below doesn't collide with the tail end of the drop.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if ((await existingIndexDimensions(collection)) === null) {
      console.log("  index dropped.");
      return;
    }
    await sleep(2000);
  }
  throw new Error(
    `Timed out waiting for '${VECTOR_INDEX}' to drop; check Atlas UI and retry.`,
  );
}

async function createVectorIndex(collection: Collection<Note>): Promise<void> {
  console.log(
    `Creating vector index '${VECTOR_INDEX}' (${config.embeddingDimensions} dims)...`,
  );
  await collection.createSearchIndex({
    name: VECTOR_INDEX,
    type: "vectorSearch",
    definition: vectorIndexDefinition(),
  });
  console.log("  index creation started (builds in the background).");
}

type PreparedEmbedding = { note: Note; embedding: number[] };

async function prepareEmbeddings(
  collection: Collection<Note>,
): Promise<PreparedEmbedding[]> {
  const notes = await collection
    .find({}, { projection: { title: 1, markdown: 1, tags: 1, updatedAt: 1 } })
    .toArray();

  if (notes.length === 0) {
    console.log("No notes to embed.");
    return [];
  }

  console.log(
    `Re-embedding ${notes.length} notes via ${config.embeddingProvider} (${config.embeddingModel})...`,
  );
  const prepared: PreparedEmbedding[] = [];
  for (const note of notes) {
    if (
      !(note.updatedAt instanceof Date) ||
      !Number.isFinite(note.updatedAt.getTime())
    ) {
      throw new Error(
        `Missing version for note ${note._id}. Repair it before re-embedding.`,
      );
    }
    const text = prepareTextForEmbedding(
      note.title ?? "",
      note.markdown ?? "",
      note.tags ?? [],
    );
    try {
      const embedding = await generateEmbedding(text, "document");
      if (!embedding)
        throw new Error(`No embedding returned for '${note.title}'.`);
      validateEmbeddingDimensions(
        embedding,
        config.embeddingDimensions,
        `Embedding for '${note.title}'`,
      );
      prepared.push({ note, embedding });
    } catch (err) {
      throw new Error(`Could not prepare embedding for '${note.title}'.`, {
        cause: err,
      });
    }
  }
  return prepared;
}

async function writeEmbeddings(
  collection: Collection<Note>,
  prepared: PreparedEmbedding[],
): Promise<EmbeddedNoteVersion[]> {
  const updated: EmbeddedNoteVersion[] = [];
  for (const { note, embedding } of prepared) {
    const updatedAt = note.updatedAt;
    const result = await collection.updateOne(
      { _id: note._id, updatedAt },
      { $set: { embedding } },
    );
    if (result.matchedCount !== 1) {
      throw new Error(
        `Remote note '${note._id}' changed during re-embedding; no pending flags were cleared.`,
      );
    }
    updated.push({ id: String(note._id), updatedAt: updatedAt.getTime() });
    process.stdout.write(`  ✓ ${note.title}\n`);
  }
  console.log(`Re-embedded ${prepared.length} notes.`);
  return updated;
}

// The local store never holds embeddings, but edits/switches may have left
// rows flagged embedding_pending. Clear them so the sync engine doesn't
// immediately re-embed everything again with a duplicate round of API calls.
function clearLocalPendingFlags(versions: EmbeddedNoteVersion[]): void {
  try {
    const sqlite = getSqlite();
    const cleared = clearPreparedPendingFlags(sqlite, versions);
    if (cleared > 0) {
      console.log(
        `Cleared embedding_pending on ${cleared} unchanged local row(s).`,
      );
    }
  } catch (err) {
    // The local DB may not exist yet (e.g. running against a fresh checkout);
    // that's fine — there are no flags to clear.
    console.warn("Could not update local SQLite flags:", err);
  } finally {
    closeSqlite();
  }
}

async function main() {
  if (!config.mongodbUri) {
    console.error("MONGODB_URI is required in .env");
    process.exit(1);
  }
  if (!keyConfigured) {
    const keyName =
      config.embeddingProvider === "voyage"
        ? "VOYAGE_API_KEY"
        : "OPENAI_API_KEY";
    console.error(
      `${keyName} is required for provider '${config.embeddingProvider}'`,
    );
    process.exit(1);
  }

  const client = new MongoClient(config.mongodbUri);
  try {
    await client.connect();
    const collection = client.db(config.dbName).collection<Note>("notes");

    const currentDims = await existingIndexDimensions(collection);
    const targetDims = config.embeddingDimensions;
    let dropped = false;
    let writtenVersions: EmbeddedNoteVersion[];
    try {
      if (keepIndex)
        console.log("Skipping vector index changes (--keep-index).");
      else if (currentDims !== targetDims) {
        console.log(
          `Vector dimensions changing ${currentDims ?? "absent"} -> ${targetDims}; rebuilding index.`,
        );
      } else
        console.log(
          `Vector index already at ${targetDims} dims; re-embedding in place.`,
        );

      writtenVersions = await runReembedPlan({
        keepIndex,
        currentDimensions: currentDims,
        targetDimensions: targetDims,
        prepare: () => prepareEmbeddings(collection),
        drop: async () => {
          dropped = true;
          await dropVectorIndex(collection);
        },
        write: (prepared) => writeEmbeddings(collection, prepared),
        create: () => createVectorIndex(collection),
      });
    } catch (err) {
      if (dropped) {
        try {
          await ensureSearchIndex(collection);
        } catch (indexErr) {
          console.error(
            "Could not restore the full-text Search index after vector rebuild failure:",
            indexErr,
          );
        }
      }
      throw err;
    }

    // Keep full-text search available after Atlas tiers that remove it with vector index drops.
    await ensureSearchIndex(collection);
    clearLocalPendingFlags(writtenVersions);
    console.log(
      "\nDone. If an index was rebuilt, allow 1-5 min for it to finish building.",
    );
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
