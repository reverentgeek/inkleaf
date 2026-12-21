import { randomUUID } from "node:crypto";
import { MongoClient, type Collection, type Db } from "mongodb";
import type { Note } from "../../src/types/index.js";

// The runner supplies only Docker's ephemeral port. A direct loopback
// connection also prevents replica set discovery from changing the target.
export function atlasLocalUri(env: NodeJS.ProcessEnv): string {
  const port = env.INKLEAF_TEST_ATLAS_PORT;
  if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error(
      "Missing or invalid Atlas Local port. Run pnpm test:atlas.",
    );
  }
  return `mongodb://127.0.0.1:${port}/?directConnection=true`;
}

export async function withAtlas(
  run: (
    notes: Collection<Note>,
    uri: string,
    name: string,
    db: Db,
  ) => Promise<void>,
) {
  const uri = atlasLocalUri(process.env);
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
      await db.command({ create: "note_revisions" });
      try {
        await run(notes, uri, name, db);
      } finally {
        await db.collection("note_revisions").drop();
      }
    } finally {
      await notes.drop();
    }
  } finally {
    await client.close();
  }
}
