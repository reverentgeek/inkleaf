# Possible Future Ideas

> **Status: ideas only, not planned, scheduled, or committed.** A scratch list
> of things that might be interesting to build. Nothing here is implemented or
> promised, and items may be dropped without ever being started.

## Notebooks

- [ ] Add UI to create new notebooks (currently hardcoded in `Sidebar.tsx:7`)
- [ ] Add notebook picker to the editor so notes can be moved between notebooks
- [ ] Add ability to rename and delete notebooks

## Library import

- [ ] Offer to reconnect links to previously imported notes, as an opt-in choice in the import preview:

  > Reconnect 12 links to previously imported notes
  > These notes are missing from the archive but have unchanged copies in your library.

  Offer it only when there is exactly one matching, unchanged, active copy with a verified import receipt. Ambiguous, edited, trashed and permanently deleted targets stay unresolved, and so do links to notes the user explicitly skipped. Until then these links stay unresolved, because a visibly unresolved link is easier to find and repair than a silently wrong one.

## Desktop packaging

- [ ] Explore `bun compile` for packaging the Express backend as a Tauri sidecar (step 1 of [2.0.0](release-plan.md#200-standalone-desktop-installation))

`bun compile` arrived in Bun 1.5 (December 18, 2026). It compiles TypeScript and npm packages to a native executable that needs neither Node nor Bun. It is **experimental** and only builds for the platform it runs on. See the [compiler docs](https://bun.com/docs/compiler/aot) and [compatibility notes](https://bun.com/docs/compiler/compatibility).

**Trial on December 22, 2026** with Bun 1.5.0 on an Apple silicon Mac, using a clean clone of `main` at `420a30a` (1.8.0). The backend needed no source changes. The build took under a second, and all 55 tests in `backend/tests/*.test.ts` passed with `bun test --aot`, as they did on Node. The benchmark ran with MongoDB disconnected.

| Median of 7 runs | Node 26.15.1 | Bun with JIT (`--no-aot`) | `bun compile` |
| --- | --- | --- | --- |
| Startup to first healthy response | 134 ms | 57 ms | 20 ms |
| Memory when idle | 106 MB | 60 MB | 49 MB |
| Memory after creating notes for 1.2 s | 155 MB | 157 MB | 104 MB |
| Notes created per second | 7,330 | 8,455 | 8,791 |
| Executable size | n/a | 136 MB | 73 MB (about 34 MB gzipped) |

To repeat the build, run this from `backend/`:

```bash
bun compile src/index.ts --outfile inkleaf-backend
```

What the trial found:

- The default database path resolves inside the read-only executable and fails with `EROFS`. Tauri must pass `SQLITE_PATH`.
- The executable doesn't find the repository's `.env`. Atlas and embedding settings need another source, outside the bundle.
- The build warns about optional MongoDB packages that aren't installed, such as `kerberos` and `snappy`. The tests passed without them.
- `--trim` saved only about 2 MB.
- The executable ran with an ad hoc signature and the hardened runtime enabled.

A second trial bundled the executable into a debug build of the Tauri app with `externalBin`. A small change to `lib.rs` started the backend on a fixed port and stopped it on exit.

- The packaged webview saved notes through the sidecar. They were still there after a relaunch, and quitting normally stopped the backend.
- Tauri signed the sidecar with the app (ad hoc). The debug app was 106 MB.
- Two compiled backends synced edits, revisions and trash through a local MongoDB 9.0.9 replica set.
- Over TLS, the backend connected with a trusted certificate and stayed offline with an untrusted one, as on Node.

**Repeated for 1.9.0 on December 23, 2026** with the same Bun version and Mac, using a clean clone of `main` at `783da1a`. The backend still compiles without errors, but **note links don't work in the executable**. The 1.8.0 trial predates note links and library import, which parse Markdown in a child process.

| 1.9.0 backend | Result |
| --- | --- |
| Tests on Node 26.15.1 | 175 of 175 passed |
| Tests with `bun test --aot`, one process per file | 131 passed, 44 failed |
| `bun compile` executable | Starts and saves notes, but link indexing fails and keeps retrying |
| `bun compile --no-aot` executable | Crashes at startup |

All the failures were in the `links`, `library-import`, `link-create` and `devices` tests. The benchmark and the Tauri trial were not repeated.

**Node trial on December 24, 2026** with the official Node 26.15.1 LTS build on the same Mac, using a clean clone of `main` at `060703e` (1.9.1 plus a test fix). The app ships the `node` binary, the backend bundled by esbuild into one 5 MB file, and `@inkleaf/note-links` as a small package next to it. **Everything tested worked without changing backend source**, because the parser still starts with a real `node --eval`.

| 1.9.1 backend, median of 7 runs | Node 26.15.1, symbols stripped | `bun compile` 1.5.0 |
| --- | --- | --- |
| Startup to first healthy response | 133 ms | 29 ms |
| Memory when idle | 100 MB | 51 MB |
| Memory after creating notes for 1.2 s | 146 MB | 103 MB |
| Notes created per second | 3,087 | 3,330 |
| Executable size | 109 MB (39 MB gzipped), plus 5 MB of JavaScript (1 MB) | 79 MB (34 MB gzipped) |
| Note links | Work | Don't work |

The figures aren't comparable with the 1.8.0 table, which used a different script. While it runs, the link parser adds about 49 MB on Node.

- **Links and import:** a note too dense to parse was refused and the server kept running. The parser stopped when the server was killed. The 79 browser tests for library import, library export, the Links panel and link actions passed against a bundled backend. The full backend suite wasn't run against the bundle.
- **Packaged app:** a debug build with `node` in `externalBin` was 142 MB. The packaged webview saved a note through the sidecar, and notes survived a quit and a forced kill. Both left no backend running and the port free.
- **Stopping after a crash:** the app holds the backend's stdin open, and a three-line wrapper stops the backend when stdin closes. This needs no polling.
- **Signing:** the app passed `codesign --verify --deep --strict` with an ad hoc signature and the hardened runtime. Node needs the `com.apple.security.cs.allow-jit` entitlement and crashes at launch without it.
- **Stripping symbols** saved 39 MB (6 MB gzipped) but removes the Node.js Foundation's signature, so the binary must be signed again.
- **Startup:** Node's compile cache (`NODE_COMPILE_CACHE`) cut startup from 91 to 70 ms in a separate run. It needs a writable folder.
- **Minimum macOS:** this Node build needs macOS 13.5. The app declares 13.3.
- **Other platforms:** Node publishes builds for Intel Macs, Windows and Linux on x64 and ARM. None were tried.

**Recommendation:** use Node for 2.0.0. It costs about 6 MB more to download and about 100 ms at startup, and keeps the parser and its memory limit. Look at Bun again if its compiler leaves experimental status.

To fix before shipping a sidecar. The first four apply only to Bun:

- [ ] Start the link parser without `--eval`. `parser-process.ts` runs `process.execPath --eval …`, but in a compiled executable `process.execPath` always runs the backend's entry point. The child starts as a second backend and exits only because its empty environment leaves it with the read-only default database path. One option is a parser mode: the backend starts itself with a `parser` argument, checked before anything else runs, and imports the parser normally. A small test program started itself and exchanged messages this way in both Bun modes. Library import uses the same code, but importing with the executable wasn't tested.
- [ ] Stop resolving the parser with `import.meta.resolve("@inkleaf/note-links")` at run time. This is what crashes the `--no-aot` executable. A parser mode would remove the need for it.
- [ ] Guard `child.channel.ref()` and `unref()` in `links.service.ts`. Bun doesn't provide `unref()` on the channel, and this is the first error the indexer hits.
- [ ] Replace the parser's memory limit. It relies on `--max-old-space-size`. A compiled child given a 128 MB limit as an argument still allocated 800 MB, and Bun's compiler docs don't mention an equivalent. The backend could watch the child's memory and stop it, but that is less exact than V8's limit.
- [x] Report a port that's already in use. The backend now says so and exits with code 1. Through 1.9.0 it logged "Backend running" and stayed alive without serving requests, because `backend/src/index.ts` ignored the error Express 5 passes to the `app.listen` callback.
- [x] Stop the backend if the app crashes. The app holds the backend's stdin open, and the backend stops when it closes.
- [x] Raise the minimum macOS version to 13.5 for the app that ships Node 26. Only `pnpm build:standalone` does. Other builds still declare 13.3.
- [x] Choose a free port at launch and tell the webview which one. The app starts the backend with `PORT=0`, reads the port it reports and limits its CSP to it. A lock file replaces the port collision that used to stop a second copy.
- [ ] Offer to import an existing library. The standalone app starts with an empty one in the app-data folder.
- [ ] Write backend errors to a log file. An app opened from the Dock discards them.

Still to check:

- [ ] Atlas Search, vector search and embeddings. `pnpm test:atlas` needs Docker, which wasn't available for the trial.
- [ ] Builds on Windows, Linux and Intel Macs, with a CI runner for each target
- [ ] Developer ID signing and notarization inside the app bundle
- [ ] Whether to ship the experimental compiler or fall back to `bun compile --no-aot`, which bundles the JavaScript and keeps the JIT. As of 1.9.0, neither runs the whole backend.
- [x] Whether to bundle Node instead, which would keep the current parser process and its memory limit. It works. See the Node trial above.
