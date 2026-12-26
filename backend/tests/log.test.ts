import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describeError } from "../src/log.js";

const SECRET = "Dear diary";

test("a description keeps codes and locations and drops everything an error quotes", () => {
  const write = Object.assign(new Error(`failed on ${SECRET}\n    at ${SECRET} (x.ts:1:1)`), {
    name: "MongoServerError",
    code: 121,
    codeName: "DocumentValidationFailure",
    op: { title: SECRET },
    errInfo: { markdown: SECRET },
    status: `${SECRET}!`,
    cause: Object.assign(new Error(SECRET), { code: "ECONNREFUSED" }),
  });
  const text = describeError(write);
  assert.match(text, /^MongoServerError \(code=121, codeName=DocumentValidationFailure\)\n\s+at .*log\.test\.ts:\d+:\d+/);
  assert.match(text, /caused by Error \(code=ECONNREFUSED\)/);
  assert.ok(!text.includes(SECRET), text);
  assert.ok(!text.includes("backend/tests"), "folders must be left out: " + text);
});

test("errors that quote their input or were changed later stay private", () => {
  const caught = (work: () => unknown) => {
    try {
      work();
    } catch (error) {
      return error;
    }
  };
  const json = caught(() => JSON.parse(`${SECRET} {`)) as Error;
  assert.ok(json.message.includes("Dear"), "the test needs an error that quotes its input");
  const renamed = new Error(SECRET);
  renamed.message = "something else";
  const named = Object.assign(new Error("x"), { name: `${SECRET} says` });
  for (const error of [json, renamed, named, SECRET, { SECRET }, null])
    assert.ok(!describeError(error).includes("Dear"), describeError(error));
});

test("SQLite errors keep the fixed text for their code", () => {
  const db = new DatabaseSync(":memory:");
  let error: unknown;
  try {
    db.prepare(`SELECT ${SECRET}`);
  } catch (e) {
    error = e;
  }
  db.close();
  assert.match(describeError(error), /errcode=1, SQL logic error/);
  assert.ok(!describeError(error).includes("diary"));
});
