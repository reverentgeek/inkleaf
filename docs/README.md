# Inkleaf Docs

The [release notes](../CHANGELOG.md) cover changes and upgrade guidance. The [release plan](release-plan.md) separates current implementation from later proposals.

## Next release

The [1.9.0 implementation plan](implementation-plan-1.9.0.md) covers stable note links, offline backlinks, favorites, split preview and portable library export and import. It includes the data formats, implementation order and release tests. The [release plan](release-plan.md#190-linked-notes-and-library-export) lists the remaining checks and measurements.

## How the app works today

Accurate descriptions of code that actually exists:

- [save-note.md](save-note.md): end-to-end walkthrough of editing a note, from keystrokes through to Atlas and async embedding generation
- [hybrid-search.md](hybrid-search.md): end-to-end walkthrough of a search, from `Cmd+K` through the query embedding to `$rankFusion` over `$search` + `$vectorSearch`
- [library-export.md](library-export.md): library archive format v1 and how an export snapshots, streams and saves it
- [library-import.md](library-import.md): how an archive is checked, previewed, uploaded in pieces and committed in one transaction
- [project-structure.md](project-structure.md): quick tour of how the backend and frontend are laid out

## Possible future ideas

Exploratory sketches. **None of this is planned, scheduled, or committed.** They're thinking-out-loud documents about directions Inkleaf could take, kept around because the reasoning might be useful to someone. Nothing here is built.

- [future-features.md](future-features.md): scratch list of feature ideas
- [hosted-api-refactor-plan.md](hosted-api-refactor-plan.md): what it would take to split the backend into a hosted API plus a local offline agent
- [multi-tenant-saas-plan.md](multi-tenant-saas-plan.md): what multi-tenancy would demand. There's no hosted Inkleaf service, and none is intended.
- [cross-platform-architecture.md](cross-platform-architecture.md): candidate approaches for running somewhere other than the macOS desktop
