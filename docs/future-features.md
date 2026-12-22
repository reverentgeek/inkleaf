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
