import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { parseNoteLinks } from "@inkleaf/note-links";

Object.assign(process.env, {
  NODE_ENV: "test",
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  OPENAI_API_KEY: "",
  VOYAGE_API_KEY: "",
});
const { app } = await import("../src/app.js");
const { getSqlite } = await import("../src/db/sqlite.js");
const { listRevisions, getRevision } = await import(
  "../src/services/revisions.service.js"
);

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

async function call(path: string, method = "GET", body?: unknown) {
  const response = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function createSource(markdown: string) {
  const { body } = await call("/notes", "POST", { title: "Source", markdown });
  return body as { _id: string; updatedAt: string; markdown: string };
}

const count = () =>
  (getSqlite().prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n;

let op = 0;
const operationId = () => `op-${Date.now()}-${++op}`;

test("creates the destination and binds the token in one transaction", async () => {
  const markdown = "Plant the [[New orchard]] soon. `[[New orchard]]`";
  const source = await createSource(markdown);
  getSqlite().prepare("UPDATE notes SET dirty = 0, embedding_pending = 0").run();
  const before = count();
  const request = {
    operationId: operationId(),
    expectedUpdatedAt: source.updatedAt,
    start: 10,
    end: 25,
    expected: "[[New orchard]]",
    title: "New orchard",
  };
  const created = await call(`/notes/${source._id}/links/create`, "POST", request);
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "created");
  const { destination, destinationId, source: saved } = created.body;
  assert.equal(destination._id, destinationId);
  assert.equal(destination.title, "New orchard");
  assert.equal(destination.markdown, "");
  assert.equal(
    saved.markdown,
    `Plant the [New orchard](inkleaf:note/${destinationId}) soon. \`[[New orchard]]\``,
  );
  assert.ok(saved.updatedAt > source.updatedAt);
  assert.equal(created.body.sourceUpdatedAt, saved.updatedAt);
  assert.equal(count(), before + 1);
  // Same flags as a normal edit, and the displaced version is kept.
  const row = getSqlite()
    .prepare("SELECT dirty, embedding_pending FROM notes WHERE id = ?")
    .get(source._id) as { dirty: number; embedding_pending: number };
  assert.deepEqual({ ...row }, { dirty: 1, embedding_pending: 1 });
  const [displaced] = listRevisions(source._id);
  assert.equal(getRevision(source._id, displaced.id)?.markdown, markdown);
  assert.deepEqual(
    parseNoteLinks(saved.markdown).map((o) => o.targetId),
    [destinationId],
  );

  // A retry after a lost reply returns the committed IDs. No second note.
  const replay = await call(`/notes/${source._id}/links/create`, "POST", request);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.status, "replayed");
  assert.equal(replay.body.destinationId, destinationId);
  assert.equal(replay.body.sourceUpdatedAt, saved.updatedAt);
  assert.equal(count(), before + 1);

  // A different payload under the same operation ID is rejected.
  const reused = await call(`/notes/${source._id}/links/create`, "POST", {
    ...request,
    title: "Other",
  });
  assert.equal(reused.status, 409);
  assert.equal(reused.body.code, "OPERATION_MISMATCH");
  assert.equal(count(), before + 1);
});

test("a stale version or changed token is refused without writes", async () => {
  const source = await createSource("See [[Pears]].");
  const before = count();
  const base = {
    expectedUpdatedAt: source.updatedAt,
    start: 4,
    end: 13,
    expected: "[[Pears]]",
    title: "Pears",
  };
  // Another edit lands first.
  const edited = await call(`/notes/${source._id}`, "PUT", {
    markdown: "See [[Pears]]!",
    expectedUpdatedAt: source.updatedAt,
  });
  assert.equal(edited.status, 200);
  const stale = await call(`/notes/${source._id}/links/create`, "POST", {
    ...base,
    operationId: operationId(),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "VERSION_CHANGED");
  assert.equal(count(), before);

  const wrongToken = await call(`/notes/${source._id}/links/create`, "POST", {
    ...base,
    operationId: operationId(),
    expectedUpdatedAt: edited.body.updatedAt,
    expected: "[[Apples]]",
  });
  assert.equal(wrongToken.status, 409);
  assert.equal(wrongToken.body.code, "TOKEN_CHANGED");

  // Matching text that is not a link token, such as inline code, is refused.
  const code = await createSource("`[[Pears]]`");
  const notLink = await call(`/notes/${code._id}/links/create`, "POST", {
    ...base,
    operationId: operationId(),
    expectedUpdatedAt: code.updatedAt,
    start: 1,
    end: 10,
  });
  assert.equal(notLink.status, 400);
  assert.equal(notLink.body.code, "NOT_A_LINK");
  assert.equal(count(), before + 1);
  assert.equal(
    (await call(`/notes/${source._id}`)).body.markdown,
    "See [[Pears]]!",
  );
});

test("a missing or malformed link can be replaced by a new note", async () => {
  const gone = "0123456789abcdef01234567";
  const markdown = `[Old](inkleaf:note/${gone}) and [bad](inkleaf:note/123)`;
  const source = await createSource(markdown);
  const first = await call(`/notes/${source._id}/links/create`, "POST", {
    operationId: operationId(),
    expectedUpdatedAt: source.updatedAt,
    start: 0,
    end: 44,
    expected: `[Old](inkleaf:note/${gone})`,
    title: "Replacement",
    label: "Old",
  });
  assert.equal(first.status, 201);
  const afterFirst = first.body.source.markdown as string;
  assert.ok(afterFirst.startsWith(`[Old](inkleaf:note/${first.body.destinationId})`));
  const start = afterFirst.indexOf("[bad]");
  const second = await call(`/notes/${source._id}/links/create`, "POST", {
    operationId: operationId(),
    expectedUpdatedAt: first.body.source.updatedAt,
    start,
    end: afterFirst.length,
    expected: "[bad](inkleaf:note/123)",
    title: "Fixed",
  });
  assert.equal(second.status, 201);
  assert.deepEqual(
    parseNoteLinks(second.body.source.markdown).map((o) => [o.label, o.targetId]),
    [
      ["Old", first.body.destinationId],
      ["Fixed", second.body.destinationId],
    ],
  );
});

test("invalid requests and missing notes are rejected without writes", async () => {
  const before = count();
  const source = await createSource("[[A]]");
  const valid = {
    operationId: operationId(),
    expectedUpdatedAt: source.updatedAt,
    start: 0,
    end: 5,
    expected: "[[A]]",
    title: "A",
  };
  for (const invalid of [
    { ...valid, operationId: "x" },
    { ...valid, title: "   " },
    { ...valid, end: 0 },
    { ...valid, expectedUpdatedAt: "yesterday" },
  ])
    assert.equal(
      (await call(`/notes/${source._id}/links/create`, "POST", invalid)).status,
      400,
    );
  assert.equal(
    (await call(`/notes/not-an-id/links/create`, "POST", valid)).status,
    400,
  );
  assert.equal(
    (await call(`/notes/0123456789abcdef01234567/links/create`, "POST", valid))
      .status,
    404,
  );
  await call(`/notes/${source._id}`, "DELETE");
  assert.equal(
    (await call(`/notes/${source._id}/links/create`, "POST", valid)).status,
    404,
  );
  assert.equal(count(), before + 1);
});

test("a failure inside the transaction rolls back the new note and the source edit", async () => {
  const { createLinkedNote } = await import("../src/services/link-create.service.js");
  const source = await createSource("Grow [[Figs]] here.");
  const db = getSqlite();
  db.prepare("UPDATE notes SET dirty = 0, embedding_pending = 0 WHERE id = ?").run(source._id);
  const snapshot = () => ({
    notes: db.prepare("SELECT id, title, markdown, updated_at, dirty FROM notes ORDER BY id").all(),
    revisions: listRevisions(source._id).map((r) => r.id),
    receipts: db.prepare("SELECT operation_id FROM link_create_receipts ORDER BY operation_id").all(),
  });
  const before = snapshot();
  // Fail the last write of the transaction, after the destination insert
  // and the source update have both run.
  db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON link_create_receipts
    BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  try {
    const request = {
      operationId: operationId(),
      expectedUpdatedAt: source.updatedAt,
      start: 5,
      end: 13,
      expected: "[[Figs]]",
      title: "Figs",
    };
    await assert.rejects(createLinkedNote(source._id, request), /injected failure/);
    assert.deepEqual(snapshot(), before);
    assert.equal(db.isTransaction, false);
    db.exec("DROP TRIGGER fail_receipt");
    // The same operation then succeeds normally.
    const result = await createLinkedNote(source._id, request);
    assert.equal(result.status, "created");
    assert.equal(count(), before.notes.length + 1);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS fail_receipt");
  }
});

test("a lookup-only replay never creates, and finds a committed create", async () => {
  const markdown = "Grow [[Service tree]].";
  const source = await createSource(markdown);
  const request = {
    operationId: operationId(),
    expectedUpdatedAt: source.updatedAt,
    start: 5,
    end: 21,
    expected: "[[Service tree]]",
    title: "Service tree",
  };
  const before = count();
  const receipts = () =>
    (getSqlite().prepare("SELECT COUNT(*) AS n FROM link_create_receipts").get() as { n: number }).n;
  const receiptsBefore = receipts();
  // The original request never arrived: a lookup finds nothing and writes
  // nothing, even though the request itself would still be valid.
  const lookup = await call(`/notes/${source._id}/links/create`, "POST", {
    ...request,
    replayOnly: true,
  });
  assert.equal(lookup.status, 404);
  assert.equal(lookup.body.code, "NOT_COMMITTED");
  assert.equal(count(), before);
  assert.equal(receipts(), receiptsBefore);
  assert.equal((await call(`/notes/${source._id}`)).body.markdown, markdown);

  // The explicit retry creates; a later lookup replays it.
  const created = await call(`/notes/${source._id}/links/create`, "POST", request);
  assert.equal(created.status, 201);
  const replay = await call(`/notes/${source._id}/links/create`, "POST", {
    ...request,
    replayOnly: true,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.status, "replayed");
  assert.equal(replay.body.destinationId, created.body.destinationId);
  assert.equal(count(), before + 1);
  // A lookup with a different request under the same ID is still refused.
  const other = await call(`/notes/${source._id}/links/create`, "POST", {
    ...request,
    title: "Rowan",
    replayOnly: true,
  });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, "OPERATION_MISMATCH");
  // replayOnly must be a boolean.
  const bad = await call(`/notes/${source._id}/links/create`, "POST", {
    ...request,
    replayOnly: "yes",
  });
  assert.equal(bad.status, 400);
});
