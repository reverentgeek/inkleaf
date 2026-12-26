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

The **Inkleaf checks** workflow runs on pull requests and on `main`. To check a branch without a pull request, start it by hand from the Actions tab. It runs everything in `pnpm test` and `pnpm test:desktop` on macOS, split into parallel jobs. A test file that runs for more than five minutes is stopped and named in the log. These commands require no Atlas credentials or embedding keys.

| Command | Coverage |
| --- | --- |
| `pnpm test` | Version consistency, API, maintenance scripts, three temporary SQLite stores syncing against a simulated remote, and Chromium using the built frontend |
| `pnpm test:desktop` | Launches of the macOS Tauri app covering a backend port chosen at launch, a standalone app that runs its own backend and copies an existing library (Apple silicon only), edits, preview and export during an Express outage, crash recovery, library export and import, and opening very large notes |
| `pnpm test:atlas` | Multi-device sync and revision recovery, text and hybrid search, SQLite fallback, and interrupted re-embedding on a fresh Atlas Local instance. Requires Docker and Bash |
| `pnpm test:release` | All three suites on macOS. Runs the isolated Atlas Local checks first |

The desktop test needs a macOS graphical session and the Tauri build tools. It builds a separate debug binary with locked Rust dependencies and a temporary frontend bundle. A test picker supplies the export path. The webview, native file write, Express and SQLite are real. The runner stops only the processes it started. It removes its temporary files on exit. The window opens behind your other windows and never takes focus.

Two more desktop scripts use the real macOS file panels, which open in front of your work, so they need `--show-dialogs`. From `frontend/`, `node tests/desktop/native.mjs --show-dialogs` checks menus, panels and refused folders. `node tests/desktop/memory.mjs --show-dialogs` measures memory near the archive limit.

### Atlas integration tests

Start a local Docker engine and run `pnpm test:atlas` from the repository root. No Atlas credentials, IP access list changes or embedding keys are needed. The **Atlas Local integration** workflow runs the same command on `main`, pull requests, manual runs and Mondays at 10:18 UTC.

The runner starts a pinned [MongoDB Atlas Local image](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-docker/) with a dynamically assigned port on `127.0.0.1`. It waits for the database and search service to become healthy and removes the container on exit. Each test owns a random database and uses synthetic vectors. The integration tests and the re-embedding subprocess skip the root `.env`. The runner discards inherited database and provider credentials.

Both `pnpm test:atlas` and `pnpm test:release` stop if Docker or Atlas Local is unavailable. There is no hosted fallback. You can still run `pnpm test` and `pnpm test:desktop` independently without Docker.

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
