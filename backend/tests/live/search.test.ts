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
  await withAtlas(async (notes, uri, name, db) => {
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
    const { searchNotes, searchWithContext, autocompleteNotes } =
      await import("../../src/services/search.service.js");
    const {
      SEARCH_INDEX,
      VECTOR_INDEX,
      searchIndexDefinition,
      vectorIndexDefinition,
      ensureVectorIndex,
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
      const dates = {
        from: new Date("2025-04-01T00:00:00Z"),
        before: new Date("2025-04-02T00:00:00Z"),
      };
      const demo = {
        notebookId: "default",
        tags: ["garden.a/spring"],
        createdAt: dates.from,
        updatedAt: dates.from,
      };
      // Each disqualifying group alone can exhaust the old unfiltered top 40.
      const closer = Array.from({ length: 45 }, (_, i) => ({
        ...demo,
        title: "Distractor " + i,
        markdown: "Irrelevant neighbor",
        embedding: [1, 0, 0],
      }));
      const previousDay = new Date("2025-03-31T00:00:00Z");
      const demoIds = await notes.insertMany([
        ...closer.map((doc) => ({ ...doc, updatedAt: dates.before })),
        ...closer.map((doc) => ({ ...doc, deletedAt: dates.from })),
        ...closer.map((doc) => ({ ...doc, tags: ["other"] })),
        {
          ...demo,
          title: "Earlier journal",
          markdown: "Joining two fruit trees",
          updatedAt: previousDay,
          createdAt: previousDay,
          deletedAt: null,
          embedding: [0.7, 0.3, 0],
        },
        { ...demo, title: "Orchard glossary", markdown: "grafting terms" },
        {
          ...demo,
          title: "Orchard tools",
          markdown: "grafting knife",
          embedding: [0.8, 0.2, 0],
        },
        {
          ...demo,
          title: "Orchard journal",
          markdown: "Joining two fruit trees",
          tags: ["garden.a/spring", "other"],
          deletedAt: null,
          embedding: [0.7, 0.3, 0],
        },
        {
          ...demo,
          title: "Orchard excluded",
          markdown: "grafting",
          updatedAt: dates.before,
          embedding: [1, 0, 0],
        },
      ]);
      await notes.createSearchIndex({
        name: SEARCH_INDEX,
        definition: searchIndexDefinition,
      });
      await notes.createSearchIndex({
        name: VECTOR_INDEX,
        type: "vectorSearch",
        // Upgrade the original embedding-only definition in place.
        definition: {
          fields: vectorIndexDefinition().fields.filter(
            (f) => f.type === "vector",
          ),
        },
      });
      const indexesReady = async (requireFilters = false) => {
        const indexes = (await notes.listSearchIndexes().toArray()) as Array<{
          name: string;
          status: string;
          queryable: boolean;
          latestDefinition?: { fields?: { path: string; type: string }[] };
        }>;
        if (indexes.some((index) => index.status === "FAILED"))
          assert.fail("Atlas index build failed");
        const vector = indexes.find((index) => index.name === VECTOR_INDEX);
        if (!vector?.queryable || vector.status !== "READY") return false;
        if (
          requireFilters &&
          !["updatedAt", "deletedAt", "tags"].every((path) =>
            vector.latestDefinition?.fields?.some(
              (f) => f.path === path && f.type === "filter",
            ),
          )
        )
          return false;
        return indexes.some(
          (index) => index.name === SEARCH_INDEX && index.queryable,
        );
      };
      await eventually("Atlas search indexes", indexesReady);
      await t.test("upgrade an embedding-only index in place", async () => {
        await ensureVectorIndex(notes, db);
        await eventually("updated vector index", () => indexesReady(true));
        await ensureVectorIndex(notes, db);
      });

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

      await eventually("filtered Atlas text and autocomplete", async () => {
        const answer = await searchWithContext("grafting", ["garden.a"], dates);
        if (answer.results.length < 2) return false;
        assert.equal(answer.fallback, "no-provider");
        assert.deepEqual(answer.results.map((r) => r.title).sort(), [
          "Orchard glossary",
          "Orchard tools",
        ]);
        assert.ok(
          answer.results.every((r) => r.explanation?.engine === "atlas"),
        );
        const suggestions = await autocompleteNotes(
          "Orch",
          ["garden.a"],
          dates,
        );
        if (suggestions.length < 3) return false;
        assert.deepEqual(suggestions.map((r) => r.title).sort(), [
          "Orchard glossary",
          "Orchard journal",
          "Orchard tools",
        ]);
        return true;
      });

      // Route the real query embedding request to a deterministic vector.
      // No embedding service, provider key or paid inference is needed.
      Object.assign(config, { voyageApiKey: "synthetic-test-key" });
      let unavailable = false;
      t.mock.method(
        globalThis,
        "fetch",
        async (input: string, init: RequestInit) => {
          assert.equal(input, "https://ai.mongodb.com/v1/embeddings");
          assert.equal(JSON.parse(String(init.body)).input_type, "query");
          if (unavailable)
            return new Response("sensitive provider error", { status: 503 });
          return Response.json({ data: [{ embedding: [1, 0, 0] }] });
        },
      );
      await t.test(
        "a date-only search finds a semantic match beyond the unfiltered top 40",
        async () => {
          const nearest = await notes
            .aggregate([
              {
                $vectorSearch: {
                  index: VECTOR_INDEX,
                  path: "embedding",
                  queryVector: [1, 0, 0],
                  numCandidates: 200,
                  limit: 40,
                },
              },
              { $project: { title: 1 } },
            ])
            .toArray();
          assert.equal(nearest.length, 40);
          assert.ok(nearest.every((doc) => doc.title !== "Earlier journal"));
          const answer = await searchWithContext("grafting", undefined, {
            from: previousDay,
            before: dates.from,
          });
          assert.equal(answer.fallback, undefined);
          assert.deepEqual(
            answer.results.map((r) => r.title),
            ["Earlier journal"],
          );
          assert.deepEqual(answer.results[0].matchedBy, ["vector"]);
        },
      );
      await t.test(
        "tag-only vector retrieval includes active notes with no deletedAt",
        async () => {
          // The index has already reached READY. Exercise the hybrid service
          // directly so a rejected filter surfaces its MongoDB error in CI.
          const { hybridSearch } =
            await import("../../src/services/hybrid-search.service.js");
          const hits = await hybridSearch("amber", [tag]);
          assert.ok(hits);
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
            keyword.highlights.some((h) =>
              h.texts.some((s) => s.type === "hit"),
            ),
          );
        },
      );

      await t.test(
        "explain keyword-only, semantic-only and overlapping ranks with the same date filter",
        async () => {
          const answer = await searchWithContext(
            "grafting",
            ["garden.a"],
            dates,
          );
          assert.equal(answer.fallback, undefined);
          const hits = answer.results;
          assert.equal(hits.length, 3);
          assert.deepEqual(
            hits.find((r) => r.title === "Orchard glossary")?.matchedBy,
            ["text"],
          );
          assert.deepEqual(
            hits.find((r) => r.title === "Orchard journal")?.matchedBy,
            ["vector"],
          );
          assert.deepEqual(
            hits.find((r) => r.title === "Orchard tools")?.matchedBy,
            ["text", "vector"],
          );
          for (const hit of hits) {
            assert.equal(hit.explanation?.engine, "hybrid");
            const parts = hit.explanation?.contributions;
            assert.ok(parts?.length && parts.length === hit.matchedBy?.length);
            for (const part of parts) {
              assert.equal(part.weight, part.pipeline === "text" ? 0.4 : 0.6);
              assert.equal(part.contribution, part.weight / (part.rank + 60));
            }
            assert.ok(
              Math.abs(
                parts.reduce((sum, p) => sum + p.contribution, 0) - hit.score,
              ) < 1e-9,
            );
            assert.ok(!("scoreDetails" in hit));
          }
          unavailable = true;
          const degraded = await searchWithContext(
            "grafting",
            ["garden.a"],
            dates,
          );
          assert.equal(degraded.fallback, "hybrid-unavailable");
          assert.equal(degraded.results.length, 2);
          assert.ok(
            degraded.results.every((r) => r.explanation?.engine === "atlas"),
          );
          assert.doesNotMatch(
            JSON.stringify(degraded),
            /synthetic-test-key|sensitive provider error/,
          );
        },
      );

      // Preserve the original all-vector fixture for the dimension migration.
      await notes.deleteMany({
        _id: { $in: Object.values(demoIds.insertedIds) },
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
          await eventually("rebuilt vector and text indexes", () =>
            indexesReady(true),
          );
        },
      );
    } finally {
      await closeConnection();
      closeSqlite();
    }
  });
});
