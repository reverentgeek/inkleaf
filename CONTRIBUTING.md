# Contributing to Inkleaf

Thanks for being here! Inkleaf is a personal project and a demo of Atlas Search and Atlas Vector Search, built in spare time. That shapes what fits well, so please skim the scope note before you start anything big.

## What's in scope

Inkleaf is deliberately small: a **single-user, offline-first desktop Markdown notebook** that shows off Atlas Search and Atlas Vector Search. It isn't trying to become a multi-user product, a hosted service, or a general-purpose note app that does everything.

Things I'd love help with:

- **Bug fixes**, ideally with steps to reproduce
- **Cross-platform fixes**, since it's developed and tested on macOS and the keyboard shortcuts all assume Cmd. Windows and Linux need attention.
- **Documentation corrections**, especially anywhere the docs have drifted from the code
- **Accessibility and keyboard navigation** improvements

Please **open an issue first** for:

- New features or new UI surfaces
- New dependencies
- Anything touching the sync engine, the soft-delete and tombstone behavior, or the SQLite schema. These have subtle correctness constraints and are easy to break in ways nothing would currently catch.
- Anything in the `docs/` sketches labeled *possible future idea*. Those are thought experiments, not a to-do list.

This isn't gatekeeping. It's so you don't spend a weekend on something that turns out not to fit.

## Getting set up

The [README](README.md) has the full walkthrough. The short version:

```bash
pnpm install         # needs Node 22.13+ (enforced), Node 24+ preferred
cp .env.example .env # add your MONGODB_URI
pnpm create-indexes
pnpm seed
pnpm dev             # browser, no Rust required
pnpm dev:tauri       # desktop window, needs Rust
```

You'll need your own MongoDB Atlas cluster, and the free M0 tier is plenty. Vector search also wants a Voyage AI or OpenAI key, but text search, editing, and sync all work without one.

## Before you open a pull request

Install Chromium once for the browser tests, then run the checks from the repository root.

```bash
pnpm --filter frontend exec playwright install chromium --only-shell
pnpm build
pnpm test
(cd frontend/src-tauri && cargo check --locked)
```

The **Inkleaf checks** workflow runs on pushes and pull requests. It runs `pnpm test` and `pnpm test:desktop` on macOS. These commands require no Atlas credentials or embedding keys.

| Command | Coverage |
| --- | --- |
| `pnpm test` | Version consistency, API, maintenance scripts, three temporary SQLite stores syncing against a simulated remote, and Chromium using the built frontend |
| `pnpm test:desktop` | Two launches of the macOS Tauri app, switching notes before autosave, preview and export during an Express outage, crash recovery, Retry and SQLite readback |
| `pnpm test:atlas` | Multi-device sync, text and hybrid search, SQLite fallback, and interrupted re-embedding. Reads `INKLEAF_TEST_MONGODB_URI` from the shell or root `.env` |
| `pnpm test:release` | All three suites on macOS. **Uses the cluster in the root `.env`** when `INKLEAF_TEST_MONGODB_URI` is unset |

The desktop test needs a macOS graphical session and the Tauri build tools. It builds a separate debug binary with locked Rust dependencies and a temporary frontend bundle. A test picker supplies the export path. The webview, native file write, Express and SQLite are real. The runner stops only the processes it started. It removes its temporary files on exit.

### Atlas integration tests

The **Atlas Local integration** workflow starts a fresh [MongoDB Atlas Local service](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-docker/#run-the-image-with-github-actions) on the Linux runner for every push, pull request, manual run and Monday at 10:18 UTC. It uses the runner’s loopback interface, requires no repository secrets and makes no connection to your hosted Atlas cluster. GitHub removes the service at job completion. The same tests run against hosted Atlas during the local release rehearsal.

To reproduce CI on a machine with Docker, start the service on an unused loopback port and wait for it to become healthy. From the repository root run

```bash
docker run --detach --rm --name inkleaf-atlas-test --publish 127.0.0.1:27018:27017 mongodb/mongodb-atlas-local:8.2.11
docker inspect --format '{{.State.Health.Status}}' inkleaf-atlas-test
# Once healthy
INKLEAF_TEST_MONGODB_URI='mongodb://127.0.0.1:27018/?directConnection=true' pnpm test:atlas
docker stop inkleaf-atlas-test
```

For hosted Atlas, run `pnpm test:release` from an approved network. Use a cluster with MongoDB Search, Vector Search and `$rankFusion` and an account that can create and drop collections and manage search indexes in disposable databases. Each test creates its own `inkleaf_test_<random hex>.notes` collection, ignores `MONGODB_DB`, and drops only the collection it created. Synthetic vectors replace paid provider requests. Hosted tests still use cluster resources. A forced termination can interrupt cleanup. Check the exact disposable namespace printed by the run before removing leftover data.

Include regression tests with bug fixes where practical. Describe any additional manual checks in the pull request, especially for changes to native dialogs or provider APIs.

## Conventions

- **Style**: there's no linter or formatter configured for the repo, so match the file you're editing. Indentation is inconsistent across the tree (sorry), and a diff that reformats untouched lines is painful to review. Small diffs, please.
- **Backend imports** use `.js` extensions, thanks to NodeNext module resolution.
- **Commits**: plain, descriptive subject lines. Use the body to explain *why* when the reason isn't obvious from the diff.
- **Version bumps**: the app version lives in six files that have to move together (the root and workspace `package.json` files, `tauri.conf.json`, `Cargo.toml`, and `Cargo.lock` via `cargo update -p inkleaf`). I normally handle this, so you don't need to bump anything in a PR.
- **Never commit secrets.** `.env` is gitignored. Keep real connection strings and API keys out of code, screenshots, and issue reports.

## Reporting bugs

The issue templates will ask, so save yourself a round trip: include your OS, your Node version (`node -v`), and whether you're in desktop (`pnpm dev:tauri`) or browser (`pnpm dev`) mode. Redact your connection string.

Security issues are different. Please **don't** open a public issue for those. See [SECURITY.md](SECURITY.md).

## Code of conduct

Everyone here follows the [Code of Conduct](CODE_OF_CONDUCT.md). Be decent to each other.

## Licensing

Inkleaf is [MIT licensed](LICENSE). By contributing, you agree your contributions ship under the same license.
