import test from "node:test";
import assert from "node:assert/strict";
import { atlasLocalUri } from "./live/atlas.js";

test("builds the isolated Atlas Local URI from the configured port", () => {
  assert.equal(
    atlasLocalUri({ INKLEAF_TEST_ATLAS_PORT: "27018" }),
    "mongodb://127.0.0.1:27018/?directConnection=true",
  );
});

test("rejects missing, nonnumeric, and out-of-range ports", () => {
  for (const env of [
    {},
    {
      MONGODB_URI: "mongodb://app.example",
      INKLEAF_TEST_MONGODB_URI: "mongodb+srv://app.example",
    },
    { INKLEAF_TEST_ATLAS_PORT: "" },
    { INKLEAF_TEST_ATLAS_PORT: "abc" },
    { INKLEAF_TEST_ATLAS_PORT: "0" },
    { INKLEAF_TEST_ATLAS_PORT: "65536" },
  ]) {
    assert.throws(() => atlasLocalUri(env), /port/i);
  }
});

test("rejects host injection in the port setting", () => {
  for (const port of [
    "27017@evil.example",
    "27017/evil",
    "evil.example:27017",
  ]) {
    assert.throws(
      () => atlasLocalUri({ INKLEAF_TEST_ATLAS_PORT: port }),
      /port/i,
    );
  }
});

test("ignores configured remote MongoDB URIs", () => {
  assert.equal(
    atlasLocalUri({
      INKLEAF_TEST_ATLAS_PORT: "27019",
      INKLEAF_TEST_MONGODB_URI: "mongodb+srv://prod.example/prod",
      MONGODB_URI: "mongodb://prod.example:27017/production",
    }),
    "mongodb://127.0.0.1:27019/?directConnection=true",
  );
});
