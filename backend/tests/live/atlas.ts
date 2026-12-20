import { randomUUID } from "node:crypto";
import { MongoClient, type Collection } from "mongodb";
import type { Note } from "../../src/types/index.js";

// Capture before importing application code (which loads the user's .env).
const uri = process.env.INKLEAF_TEST_MONGODB_URI;
export async function withAtlas(
  run: (notes: Collection<Note>, uri: string, name: string) => Promise<void>,
) {
  if (!uri)
    throw new Error(
      "Set INKLEAF_TEST_MONGODB_URI explicitly to run the live Atlas tests.",
    );
  const name = "inkleaf_test_" + randomUUID().replaceAll("-", "");
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 30000,
  });
  try {
    const db = client.db(name);
    console.log("Disposable Atlas namespace:", name + ".notes");
    // A failed create (including a namespace collision) must never run cleanup.
    await db.command({ create: "notes" });
    const notes = db.collection<Note>("notes");
    try {
      await run(notes, uri, name);
    } finally {
      await notes.drop();
    }
  } finally {
    await client.close();
  }
}
