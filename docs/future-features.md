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

To fix before shipping a sidecar:

- [ ] Report a port that's already in use. The backend logs "Backend running" and stays alive without serving requests. This also happens on Node in 1.8.0. The likely cause is that the `app.listen` callback in `backend/src/index.ts` ignores the error Express 5 passes to it.
- [ ] Stop the backend if the app crashes. After a forced kill, the old backend kept the port. The relaunched app started a second backend but talked to the old one.
- [ ] Choose a free port at launch and tell the webview which one. `VITE_API_URL` and the CSP fix the API address at build time.

Still to check:

- [ ] Atlas Search, vector search and embeddings. `pnpm test:atlas` needs Docker, which wasn't available for the trial.
- [ ] Builds on Windows, Linux and Intel Macs, with a CI runner for each target
- [ ] Developer ID signing and notarization inside the app bundle
- [ ] Whether to ship the experimental compiler or fall back to `bun compile --no-aot`, which bundles the JavaScript and keeps the JIT
