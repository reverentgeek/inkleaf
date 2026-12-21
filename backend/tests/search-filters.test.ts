import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";

Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  OPENAI_API_KEY: "",
  VOYAGE_API_KEY: "",
});
const { app } = await import("../src/app.js");
const { getSqlite } = await import("../src/db/sqlite.js");
let server: Server;
let base: string;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = `http://127.0.0.1:${address.port}/api`;
});
after(() => server.close());

const request = (path: string) => fetch(base + path);

test("search and autocomplete apply literal hierarchical tags and modified date bounds", async () => {
  const make = async (title: string, tags: string[], updatedAt: number) => {
    const response = await fetch(base + "/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, markdown: "needle body", tags }),
    });
    assert.equal(response.status, 201);
    const note = await response.json();
    getSqlite()
      .prepare("UPDATE notes SET updated_at = ? WHERE id = ?")
      .run(updatedAt, note._id);
    return note._id as string;
  };
  const start = Date.parse("2024-03-01T00:00:00.000Z");
  await make("Needle exact", ["work/dev"], start);
  await make("Needle child", ["work/dev/ui"], start + 1000);
  await make("Needle sibling", ["work/development"], start + 1000);
  await make("Needle next", ["work/dev"], start + 2000);
  await make("Needle earlier", ["work/dev"], start - 1);
  await make("Needle other", ["w.rk/dev"], start + 1000);

  const query = `modifiedFrom=${encodeURIComponent(new Date(start).toISOString())}&modifiedBefore=${encodeURIComponent(new Date(start + 2000).toISOString())}&tags=${encodeURIComponent("work/dev")}`;
  const searchResponse = await request(`/search?q=needle&${query}`);
  assert.equal(searchResponse.status, 200);
  const search = await searchResponse.json();
  assert.deepEqual(search.map((item: { title: string }) => item.title).sort(), [
    "Needle child",
    "Needle exact",
  ]);
  assert.equal(
    searchResponse.headers.get("X-Inkleaf-Search-Fallback"),
    "offline",
  );
  assert.equal(
    search.every(
      (item: { explanation?: { engine?: string } }) =>
        item.explanation?.engine === "local",
    ),
    true,
  );

  const autocomplete = await (
    await request(`/search/autocomplete?q=Needle&${query}`)
  ).json();
  assert.deepEqual(
    autocomplete.map((item: { title: string }) => item.title).sort(),
    ["Needle child", "Needle exact"],
  );
});

test("search filters reject malformed, duplicated, and reversed values", async () => {
  for (const path of [
    "/search?q=x&modifiedFrom=2024-02-30T00:00:00Z",
    "/search?q=x&modifiedBefore=2024-01-01T00:00:00%2B00:00",
    "/search?q=x&modifiedFrom=2024-01-01T00:00:00Z&modifiedFrom=2024-01-02T00:00:00Z",
    "/search?q=x&modifiedFrom=2024-02-01T00:00:00Z&modifiedBefore=2024-01-01T00:00:00Z",
    "/search?q=x&tags=work%00dev",
    "/search?q=x&tags=work&tags=dev",
    "/search/autocomplete?q=x&modifiedBefore=not-a-date",
  ]) {
    assert.equal((await request(path)).status, 400, path);
  }
});

test("empty autocomplete still returns an empty list with valid filters", async () => {
  const response = await request(
    "/search/autocomplete?modifiedFrom=2024-01-01T00%3A00%3A00Z",
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
});

test("an empty response still explains offline fallback without exposing private details", async () => {
  const res = await request("/search?q=unknownstring");
  assert.deepEqual(await res.json(), []);
  assert.equal(res.headers.get("X-Inkleaf-Search-Fallback"), "offline");
  assert.match(
    res.headers.get("Access-Control-Expose-Headers") ?? "",
    /X-Inkleaf-Search-Fallback/i,
  );
});
