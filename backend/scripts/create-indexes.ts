import { MongoClient } from "mongodb";
import { config } from "../src/config.js";
import {
  ensureSearchIndex,
  ensureVectorIndex,
} from "../src/db/search-indexes.js";

const uri = config.mongodbUri;
const dbName = config.dbName;

async function main() {
  if (!uri) {
    console.error("MONGODB_URI is required in .env");
    process.exit(1);
  }

  const client = new MongoClient(uri);

  try {
    await client.connect();
    const db = client.db(dbName);
    console.log(
      `Creating search indexes in MongoDB namespace '${dbName}.notes'...`,
    );

    // Ensure the collection exists (required before creating search indexes)
    const collections = await db.listCollections({ name: "notes" }).toArray();
    if (collections.length === 0) {
      await db.createCollection("notes");
      console.log("Created 'notes' collection");
    }

    const notes = db.collection("notes");
    await ensureSearchIndex(notes);
    console.log(
      `Ensuring Vector Search index ` +
        `(${config.embeddingDimensions} dims, provider: ${config.embeddingProvider})...`,
    );
    await ensureVectorIndex(notes, db);

    console.log("\nAny index changes build in the background.");
    console.log("Check Atlas UI to verify index status.");
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
