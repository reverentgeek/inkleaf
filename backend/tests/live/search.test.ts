import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ObjectId } from "mongodb";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withAtlas } from "./atlas.js";

async function eventually(
  description: string,
  matches: () => Promise<boolean>,
) {
  const deadline = Date.now() + 240_000;
  do {
    if (await matches()) return;
    await delay(2000);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for " + description);
}

test("Atlas text, hybrid retrieval and disconnected fallback", async (t) => {
  await withAtlas(async (notes, uri, name) => {
    Object.assign(process.env, {
      MONGODB_URI: uri,
      MONGODB_DB: name,
      SQLITE_PATH: ":memory:",
      EMBEDDING_PROVIDER: "voyage",
      EMBEDDING_DIMENSIONS: "3",
      VOYAGE_API_KEY: "",
      OPENAI_API_KEY: "",
      HYBRID_TEXT_WEIGHT: "0.4",
      HYBRID_VECTOR_WEIGHT: "0.6",
    });
    const { config } = await import("../../src/config.js");
    const { closeConnection } = await import("../../src/db/connection.js");
    const { closeSqlite } = await import("../../src/db/sqlite.js");
    const { syncNow, isOnline } =
      await import("../../src/services/sync.service.js");
    const { searchNotes } =
      await import("../../src/services/search.service.js");
    const {
      SEARCH_INDEX,
      VECTOR_INDEX,
      searchIndexDefinition,
      vectorIndexDefinition,
    } = await import("../../src/db/search-indexes.js");
    assert.equal(config.dbName, name);
    const tag = "parent.a";
    const now = new Date();
    const base = {
      tags: [tag + "/child"],
      notebookId: "default",
      createdAt: now,
      updatedAt: now,
      embedding: [1, 0, 0],
    };
    try {
      await notes.insertMany([
        {
          ...base,
          title: "Keyword",
          markdown: "amber phrase highlight",
          embedding: [0, 1, 0],
        },
        { ...base, title: "Vector", markdown: "semantic neighbor only" },
        { ...base, title: "Trash", markdown: "amber hidden", deletedAt: now },
        {
          ...base,
          title: "Wrong tag",
          markdown: "amber excluded",
          tags: ["parentXa/child"],
        },
      ]);
      await notes.createSearchIndex({
        name: SEARCH_INDEX,
        definition: searchIndexDefinition,
      });
      await notes.createSearchIndex({
        name: VECTOR_INDEX,
        type: "vectorSearch",
        definition: vectorIndexDefinition(),
      });
      const indexesReady = async () => {
        const indexes = (await notes.listSearchIndexes().toArray()) as Array<{
          name: string;
          status: string;
          queryable: boolean;
        }>;
        if (indexes.some((index) => index.status === "FAILED"))
          assert.fail("Atlas index build failed");
        return [SEARCH_INDEX, VECTOR_INDEX].every((name) =>
          indexes.some((index) => index.name === name && index.queryable),
        );
      };
      await eventually("Atlas search indexes", indexesReady);

      await syncNow();
      assert.ok(
        isOnline(),
        "Expected sync to connect to the disposable database",
      );
      await eventually("Atlas keyword highlights", async () => {
        const hits = await searchNotes("amber", [tag]);
        if (!hits.length) return false;
        assert.deepEqual(
          hits.map((hit) => hit.title),
          ["Keyword"],
        );
        // SQLite fallback returns string IDs, so a text index error cannot pass.
        assert.ok(
          hits[0]._id instanceof ObjectId,
          "Atlas text search fell back to SQLite",
        );
        return hits[0].highlights.some(
          (h) => h.path === "markdown" && h.texts.some((s) => s.type === "hit"),
        );
      });

      // Route the real query embedding request to a deterministic vector.
      // No embedding service, provider key or paid inference is needed.
      Object.assign(config, { voyageApiKey: "synthetic-test-key" });
      t.mock.method(
        globalThis,
        "fetch",
        async (input: string, init: RequestInit) => {
          assert.equal(input, "https://ai.mongodb.com/v1/embeddings");
          assert.equal(JSON.parse(String(init.body)).input_type, "query");
          return Response.json({ data: [{ embedding: [1, 0, 0] }] });
        },
      );
      await eventually("vector-only and keyword hits", async () => {
        const hits = await searchNotes("amber", [tag]);
        if (hits.length < 2) return false;
        assert.deepEqual(hits.map((hit) => hit.title).sort(), [
          "Keyword",
          "Vector",
        ]);
        const keyword = hits.find((hit) => hit.title === "Keyword")!;
        const vector = hits.find((hit) => hit.title === "Vector")!;
        assert.deepEqual(vector.matchedBy, ["vector"]);
        assert.ok(vector.highlights.length);
        assert.ok(keyword.matchedBy?.includes("text"));
        assert.ok(
          keyword.highlights.some((h) => h.texts.some((s) => s.type === "hit")),
        );
        return true;
      });

      await closeConnection();
      Object.assign(config, { mongodbUri: "" });
      await syncNow();
      assert.equal(isOnline(), false);
      const local = await searchNotes("amber", [tag]);
      assert.deepEqual(
        local.map((hit) => hit.title),
        ["Keyword"],
      );

      await t.test(
        "interrupted dimension change keeps the old index and can be retried",
        async () => {
          // Run the real maintenance CLI in the backend workspace. Give it only
          // this test's namespace and a synthetic document embedding provider.
          const migrate = (outage: boolean) =>
            promisify(execFile)(
              process.execPath,
              [
                "--import",
                "tsx",
                "--import",
                "./tests/live/provider.mjs",
                "scripts/reembed.ts",
              ],
              {
                cwd: new URL("../../", import.meta.url),
                timeout: 180_000,
                env: {
                  ...process.env,
                  MONGODB_URI: uri,
                  MONGODB_DB: name,
                  SQLITE_PATH: ":memory:",
                  EMBEDDING_DIMENSIONS: "4",
                  VOYAGE_API_KEY: "synthetic-test-key",
                  TEST_PROVIDER_OUTAGE: outage ? "1" : "0",
                },
              },
            );
          await assert.rejects(
            migrate(true),
            /Simulated provider interruption/,
          );
          const indexes = await notes.listSearchIndexes().toArray();
          assert.ok(indexes.some((index) => index.name === VECTOR_INDEX));
          assert.ok(
            (await notes.find().toArray()).every(
              (note) => note.embedding?.length === 3,
            ),
          );
          await migrate(false);
          assert.ok(
            (await notes.find().toArray()).every(
              (note) => note.embedding?.length === 4,
            ),
          );
          await eventually("rebuilt vector and text indexes", indexesReady);
        },
      );
    } finally {
      await closeConnection();
      closeSqlite();
    }
  });
});
