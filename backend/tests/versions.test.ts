import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("all six release versions agree", () => {
  const read = (path: string) =>
    readFileSync(new URL("../../" + path, import.meta.url), "utf8");
  const version = JSON.parse(read("package.json")).version;
  assert.ok(version);
  for (const path of [
    "frontend/package.json",
    "backend/package.json",
    "frontend/src-tauri/tauri.conf.json",
  ]) {
    assert.equal(JSON.parse(read(path)).version, version, path);
  }
  for (const file of ["Cargo.toml", "Cargo.lock"]) {
    const cargo = read("frontend/src-tauri/" + file);
    const match = cargo.match(/^name = "inkleaf"\r?\nversion = "([^"]+)"/m);
    assert.equal(match?.[1], version, file);
  }
});
