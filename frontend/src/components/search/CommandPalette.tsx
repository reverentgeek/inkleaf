import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Command } from "cmdk";
import {
  Search,
  FileText,
  CloudOff,
  SlidersHorizontal,
  BookmarkPlus,
  Trash2,
} from "lucide-react";
import { useSearch } from "../../hooks/useSearch";
import { useAppStore } from "../../stores/appStore";
import type { SearchFilters } from "../../api/client";
import SearchResults from "./SearchResults";
import {
  readSavedSearches,
  writeSavedSearches,
  type SavedSearch,
} from "./savedSearches";

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onSelectNote: (id: string) => void;
}
const emptyFilters: SearchFilters = {};
const stop = (e: React.SyntheticEvent) => e.stopPropagation();

export default function CommandPalette({
  open,
  onClose,
  onSelectNote,
}: CommandPaletteProps) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<SearchFilters>(emptyFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [saved, setSaved] = useState<SavedSearch[]>([]);
  const [saveName, setSaveName] = useState("");
  const [storageWarning, setStorageWarning] = useState("");
  const status = useAppStore((s) => s.syncStatus);
  const notes = useAppStore((s) => s.notes);
  const tagSuggestions = useMemo(() => {
    if (!open || !filtersOpen) return [];
    const paths = new Set<string>();
    for (const note of notes) {
      for (const tag of note.tags) {
        paths.add(tag);
        const slash = tag.indexOf("/");
        if (slash > 0) paths.add(tag.slice(0, slash));
      }
    }
    return [...paths].sort();
  }, [open, filtersOpen, notes]);
  // Without Atlas, keyword search on this device is the normal case.
  const localOnly = status?.configured === false;
  const activeCount = Object.values(filters).filter(Boolean).length;
  const invalidRange = Boolean(
    filters.from && filters.through && filters.from > filters.through,
  );
  const {
    searchResults,
    autocompleteResults,
    isSearching,
    failed,
    fallbackMessage,
  } = useSearch(open && !invalidRange ? query : "", filters);
  const handleSelect = useCallback(
    (id: string) => {
      onSelectNote(id);
      onClose();
    },
    [onSelectNote, onClose],
  );

  useEffect(() => {
    if (!open) {
      setQuery("");
      setFilters(emptyFilters);
      setFiltersOpen(false);
      setSaveName("");
      setStorageWarning("");
    } else setSaved(readSavedSearches());
  }, [open]);

  const update = (key: keyof SearchFilters, value: string) =>
    setFilters((current) => ({ ...current, [key]: value || undefined }));
  const persist = (next: SavedSearch[]) => {
    if (writeSavedSearches(next)) {
      setSaved(next);
      setStorageWarning("");
      setSaveName("");
    } else
      setStorageWarning(
        "Couldn’t update saved searches. Browser storage is full or unavailable.",
      );
  };
  const saveCurrent = () => {
    const name = saveName.trim();
    if (!name || !query.trim() || invalidRange) return;
    persist([
      {
        id: crypto.randomUUID(),
        name: name.slice(0, 80),
        query,
        filters: { ...filters },
      },
      ...saved,
    ]);
  };

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-3 py-[8vh] sm:pt-[16vh]"
      role="dialog"
      aria-label="Search notes"
      data-testid="command-palette"
    >
      <div
        className="fixed inset-0 bg-black/60"
        onClick={onClose}
        aria-hidden="true"
      />
      <Command
        onKeyDownCapture={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onClose();
          }
        }}
        className="relative w-full max-w-xl overflow-hidden rounded-xl border border-ink-border-strong bg-ink-bg-primary shadow-2xl"
        shouldFilter={false}
      >
        <div className="flex items-center border-b border-ink-border px-4">
          <Search size={16} className="shrink-0 text-ink-text-faint" />
          <Command.Input
            ref={input}
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={
              status?.online
                ? "Search notes, or describe what you’re looking for…"
                : "Search notes"
            }
            className="min-w-0 flex-1 px-3 py-3 text-sm text-ink-text-secondary outline-none placeholder:text-ink-text-placeholder"
          />
          {isSearching && (
            <div
              aria-label="Searching"
              className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-ink-accent-light border-t-transparent"
            />
          )}
          <button
            type="button"
            data-testid="search-filters-toggle"
            aria-label="Search filters and saved searches"
            title="Filters and saved searches"
            aria-expanded={filtersOpen}
            aria-controls="search-filters"
            onClick={() => setFiltersOpen((v) => !v)}
            className="ml-2 flex shrink-0 items-center gap-1 rounded px-2 py-1.5 text-xs text-ink-text-muted hover:bg-ink-bg-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink-accent-light"
            onKeyDown={stop}
          >
            <SlidersHorizontal size={14} /> Filters
            {activeCount > 0 && (
              <span className="rounded-full bg-ink-accent-light px-1.5 text-ink-bg-primary">
                {activeCount}
              </span>
            )}
          </button>
        </div>

        {filtersOpen && (
          <section
            id="search-filters"
            data-testid="search-filters"
            className="max-h-[42vh] space-y-3 overflow-y-auto border-b border-ink-border bg-ink-bg-secondary/40 p-3 sm:max-h-[45vh]"
            onKeyDown={stop}
          >
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
              <label className="col-span-2 sm:col-span-1 min-w-0 text-xs text-ink-text-muted">
                Tags{" "}
                <span className="text-ink-text-faint">(comma separated)</span>
                <input
                  data-testid="search-filter-tags"
                  value={filters.tags ?? ""}
                  onChange={(e) => update("tags", e.target.value)}
                  list="search-tag-suggestions"
                  placeholder="work, project/alpha"
                  className="mt-1 w-full rounded-md border border-ink-border bg-ink-bg-primary px-2 py-2 text-sm text-ink-text-secondary outline-none focus:border-ink-accent-light"
                />
                <datalist id="search-tag-suggestions">
                  {tagSuggestions.map((tag) => (
                    <option key={tag} value={tag} />
                  ))}
                </datalist>
              </label>
              <label className="text-xs text-ink-text-muted">
                Modified from
                <input
                  data-testid="search-filter-from"
                  type="date"
                  max="9999-12-30"
                  value={filters.from ?? ""}
                  onChange={(e) => update("from", e.target.value)}
                  className="mt-1 block min-w-0 w-full rounded-md border border-ink-border-strong dark:[color-scheme:dark] bg-ink-bg-primary px-2 py-2 text-sm text-ink-text-secondary"
                />
              </label>
              <label className="text-xs text-ink-text-muted">
                Through
                <input
                  data-testid="search-filter-through"
                  type="date"
                  max="9999-12-30"
                  value={filters.through ?? ""}
                  onChange={(e) => update("through", e.target.value)}
                  className="mt-1 block min-w-0 w-full rounded-md border border-ink-border-strong dark:[color-scheme:dark] bg-ink-bg-primary px-2 py-2 text-sm text-ink-text-secondary"
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {invalidRange && (
                <p
                  role="alert"
                  data-testid="search-filter-range-warning"
                  className="mr-auto text-xs text-amber-500"
                >
                  “Modified from” must be on or before “Through”.
                </p>
              )}
              <button
                type="button"
                data-testid="search-filter-clear"
                onClick={() => setFilters(emptyFilters)}
                className="rounded px-2 py-1.5 text-xs text-ink-text-muted hover:bg-ink-bg-secondary"
                onKeyDown={stop}
              >
                Clear filters
              </button>
              {query.trim() && (
                <>
                  <input
                    aria-label="Saved search name"
                    data-testid="saved-query-name"
                    maxLength={80}
                    value={saveName}
                    onChange={(e) => setSaveName(e.target.value)}
                    placeholder="Name this search"
                    className="min-w-0 flex-1 rounded border border-ink-border bg-ink-bg-primary px-2 py-1.5 text-xs text-ink-text-secondary"
                    onKeyDown={(e) => {
                      stop(e);
                      if (e.key === "Enter") saveCurrent();
                    }}
                  />
                  <button
                    type="button"
                    data-testid="saved-query-save"
                    disabled={!saveName.trim() || !query.trim() || invalidRange}
                    onClick={saveCurrent}
                    className="flex items-center gap-1 rounded px-2 py-1.5 text-xs text-ink-accent-lighter hover:bg-ink-bg-secondary disabled:opacity-40"
                    onKeyDown={stop}
                  >
                    <BookmarkPlus size={13} />
                    Save
                  </button>
                </>
              )}
            </div>
            {storageWarning && (
              <p role="alert" className="text-xs text-amber-500">
                {storageWarning}
              </p>
            )}
            {saved.length > 0 && (
              <div
                className="flex flex-wrap gap-1.5 border-t border-ink-border pt-2"
                role="group"
                aria-label="Saved searches"
              >
                <span className="w-full text-xs font-medium text-ink-text-muted">
                  Saved searches
                </span>
                {saved.map((item) => (
                  <span
                    key={item.id}
                    className="inline-flex max-w-full items-center rounded-md bg-ink-bg-secondary text-xs"
                  >
                    <button
                      type="button"
                      data-testid="saved-query-apply"
                      onClick={() => {
                        setQuery(item.query);
                        setFilters({ ...item.filters });
                        setSaveName("");
                        input.current?.focus();
                      }}
                      className="truncate px-2 py-1.5 text-ink-text-secondary hover:text-ink-accent-lighter"
                      title={`Apply ${item.name}`}
                    >
                      {item.name}
                    </button>
                    <button
                      type="button"
                      data-testid="saved-query-delete"
                      aria-label={`Delete ${item.name}`}
                      onClick={() =>
                        persist(saved.filter((s) => s.id !== item.id))
                      }
                      className="rounded-r p-1.5 text-ink-text-faint hover:text-ink-danger-light"
                    >
                      <Trash2 size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </section>
        )}

        {status &&
          !status.online &&
          !localOnly &&
          !fallbackMessage &&
          (!query.trim() || isSearching || failed) && (
            <div className="flex items-center gap-1.5 border-b border-ink-border px-4 py-1.5 text-xs text-amber-500">
              <CloudOff size={12} />
              {status.lastError === "Backend unreachable"
                ? "Local server unavailable. Search may fail."
                : "Atlas is offline. Searching by keyword only."}
            </div>
          )}
        {fallbackMessage && !localOnly && (
          <div
            role="status"
            data-testid="search-fallback-message"
            className="border-b border-ink-border px-4 py-1.5 text-xs text-amber-500"
          >
            {fallbackMessage}
          </div>
        )}
        {autocompleteResults.length > 0 && (
          <div className="border-b border-ink-border px-2 py-1">
            <div className="flex flex-wrap gap-1">
              {autocompleteResults.map((r) => (
                <button
                  key={r._id}
                  onKeyDown={stop}
                  onClick={() => handleSelect(r._id)}
                  className="flex max-w-full items-center gap-1 rounded bg-ink-bg-secondary px-2 py-1 text-left text-xs text-ink-text-muted hover:bg-ink-bg-elevated hover:text-ink-text-secondary"
                >
                  <FileText size={10} className="shrink-0" />
                  <span className="truncate">{r.title}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <Command.List
          aria-disabled={invalidRange}
          className={`max-h-[min(20rem,50vh)] overflow-y-auto p-2 ${invalidRange ? "pointer-events-none opacity-40" : ""}`}
        >
          {query.trim() &&
            !invalidRange &&
            !isSearching &&
            searchResults.length === 0 && (
              <Command.Empty className="p-4 text-center text-sm text-ink-text-faint">
                {failed ? "Search unavailable. Try again." : "No results found"}
              </Command.Empty>
            )}
          {!invalidRange && (
            <SearchResults
              key={JSON.stringify([query, filters])}
              results={searchResults}
              onSelect={handleSelect}
            />
          )}
        </Command.List>
      </Command>
    </div>
  );
}
