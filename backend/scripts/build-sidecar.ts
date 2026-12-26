// Prepares what a standalone desktop build carries, in
// frontend/src-tauri/sidecar: the official Node binary and the bundled
// backend. Run through `pnpm build:standalone`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build, type BuildOptions } from "esbuild";

// Change both together. The digest is in https://nodejs.org/dist/<version>/SHASUMS256.txt.
const NODE_VERSION = "v26.15.1";
const NODE_SHA256 = "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515";

if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("Standalone builds support only Apple silicon Macs so far");

const repo = join(import.meta.dirname, "../..");
const out = join(repo, "frontend/src-tauri/sidecar");
const backend = join(out, "backend");
const release = `node-${NODE_VERSION}-darwin-arm64`;
const archive = join(out, `${release}.tar.gz`);
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

await mkdir(out, { recursive: true });
const cached = await readFile(archive).catch(() => null);
if (!cached || sha256(cached) !== NODE_SHA256) {
  const url = `https://nodejs.org/dist/${NODE_VERSION}/${release}.tar.gz`;
  console.log(`Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (sha256(data) !== NODE_SHA256) throw new Error(`${url} has the wrong SHA-256`);
  await writeFile(archive + ".partial", data);
  await rename(archive + ".partial", archive);
}

await rm(backend, { recursive: true, force: true });
const links = join(backend, "node_modules/@inkleaf/note-links");
await mkdir(links, { recursive: true });
execFileSync("tar", ["-xzf", archive, "-C", out, `${release}/bin/node`, `${release}/LICENSE`]);
const node = join(out, "node-aarch64-apple-darwin");
await rename(join(out, release, "bin/node"), node);
await chmod(node, 0o755);
await cp(join(out, release, "LICENSE"), join(backend, "NODE-LICENSE"));
await rm(join(out, release), { recursive: true });

const common: BuildOptions = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  logLevel: "warning",
  // CommonJS dependencies call require() for Node's own modules.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
};
await build({
  ...common,
  entryPoints: [join(repo, "backend/src/sidecar.ts"), join(repo, "backend/src/copy-library.ts")],
  outdir: backend,
  outExtension: { ".js": ".mjs" },
  // Optional MongoDB packages. The driver works without them.
  external: [
    "@aws-sdk/credential-providers", "@mongodb-js/zstd", "gcp-metadata", "kerberos",
    "mongodb-client-encryption", "snappy", "socks",
  ],
});
// The parser process imports this by the URL the backend resolves at run time.
await build({
  ...common,
  entryPoints: [join(repo, "packages/note-links/dist/index.js")],
  outfile: join(links, "index.js"),
});
await writeFile(
  join(links, "package.json"),
  JSON.stringify({ name: "@inkleaf/note-links", type: "module", exports: "./index.js" }),
);
console.log(`Prepared the sidecar with Node ${NODE_VERSION}`);
