import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { activeNoteFilter } from "../src/services/search-filter.js";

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
after(() => {
  server.close();
});

function request(path: string, method = "GET", body?: unknown) {
  return fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("reject invalid data before it reaches SQLite", async () => {
  for (const invalid of [
    { tags: 42 },
    { tags: [null] },
    { title: false },
    { markdown: {} },
  ]) {
    assert.equal((await request("/notes", "POST", invalid)).status, 400);
  }
  const badJson = await fetch(base + "/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(badJson.status, 400);
  assert.equal(
    (await request("/notes", "POST", { markdown: "x".repeat(5 * 1024 * 1024) }))
      .status,
    413,
  );
  assert.deepEqual(await (await request("/notes")).json(), []);
});

test("compare-and-save rejects stale edits, including same-millisecond updates", async () => {
  const note = await (
    await request("/notes", "POST", { title: "Original" })
  ).json();
  const url = "/notes/" + note._id;
  const patch = {
    expectedUpdatedAt: note.updatedAt,
    title: "New title",
    markdown: "New body",
    tags: ["one"],
  };
  const saved = await (await request(url, "PUT", patch)).json();
  assert.ok(saved.updatedAt > note.updatedAt);
  assert.equal(
    (await request(url, "PUT", { ...patch, title: "Stale" })).status,
    409,
  );
  assert.equal((await request(url, "PUT", { tags: 42 })).status, 400);
  assert.deepEqual(await (await request(url)).json(), saved);
  assert.equal(
    (await request(url, "PUT", { title: "Legacy client" })).status,
    200,
  );
});

test("trash, restore and queued purge preserve FTS visibility and literal tag paths", async () => {
  const note = await (
    await request("/notes", "POST", {
      title: "Needle",
      markdown: "Full body",
      tags: ["work/dev"],
    })
  ).json();
  const path = "/notes/" + note._id;
  async function count(tag = "work") {
    const results = await (
      await request("/search?q=Needle&tags=" + encodeURIComponent(tag))
    ).json();
    return results.length;
  }
  assert.equal(await count(), 1);
  assert.equal(await count("w_rk"), 0);
  assert.equal(await count("w%"), 0);
  await request(path, "DELETE");
  assert.equal(await count(), 0);
  assert.equal(
    (await (await request(path + "/restore", "POST")).json()).markdown,
    "Full body",
  );
  assert.equal(await count(), 1);
  await request(path, "DELETE");
  await request(path + "/permanent", "DELETE");
  assert.equal((await request(path + "/restore", "POST")).status, 404);
  assert.deepEqual(await (await request("/notes/trash")).json(), []);
});

test("purges report exactly which notes they marked", async () => {
  const create = async (title: string) =>
    (await (await request("/notes", "POST", { title })).json())._id as string;
  const active = await create("Purge active");
  const trashed = await create("Purge trashed");
  const restored = await create("Purge restored");
  for (const id of [trashed, restored]) await request(`/notes/${id}`, "DELETE");
  // A note outside Trash is never marked by a per-note purge.
  assert.equal((await request(`/notes/${active}/permanent`, "DELETE")).status, 404);
  await request(`/notes/${restored}/restore`, "POST");
  const body = await (await request("/notes/trash", "DELETE")).json();
  assert.ok(body.ids.includes(trashed));
  assert.ok(!body.ids.includes(restored) && !body.ids.includes(active));
  assert.equal(body.purged, body.ids.length);
  const again = await (await request("/notes/trash", "DELETE")).json();
  assert.deepEqual(again, { success: true, purged: 0, ids: [] });
  assert.equal(
    (await (await request(`/notes/${active}`)).json()).title,
    "Purge active",
  );
});

test("legacy bad tags cannot break note listing or local search", async () => {
  const n = await (
    await request("/notes", "POST", { title: "Malformed" })
  ).json();
  getSqlite().prepare("UPDATE notes SET tags = '42' WHERE id = ?").run(n._id);
  assert.deepEqual((await (await request("/notes/" + n._id)).json()).tags, []);
  assert.deepEqual(
    (await (await request("/search?q=Malformed")).json())[0].tags,
    [],
  );
});

test("Atlas filter treats metacharacters literally and excludes trash", () => {
  const filter = activeNoteFilter(["a.b+", "x"]);
  assert.equal(filter.deletedAt, null);
  const matches = (tag: string) => filter.tags?.$in.some((re) => re.test(tag));
  assert.ok(matches("a.b+/sub"));
  assert.ok(matches("x"));
  assert.ok(!matches("acbb"));
  assert.ok(!matches("xy"));
});
