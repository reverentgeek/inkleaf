// Explicit local release rehearsal. Only this command opts into the project's
// cluster. The ordinary test suite and CI never inherit that connection.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

let uri = process.env.INKLEAF_TEST_MONGODB_URI;
if (!uri) {
  const local = parseEnv(
    readFileSync(new URL("../.env", import.meta.url), "utf8"),
  );
  uri = local.INKLEAF_TEST_MONGODB_URI || local.MONGODB_URI;
}
if (!uri) throw new Error("Missing Atlas URI for the release rehearsal.");
execFileSync("pnpm", ["test:atlas"], {
  stdio: "inherit",
  env: { ...process.env, INKLEAF_TEST_MONGODB_URI: uri },
});
