import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Command } from "cmdk";
import {
  Search,
  CloudOff,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useSearch } from "../../hooks/useSearch";
import { useAppStore } from "../../stores/appStore";
import type { SearchFilters } from "../../api/client";
import { Button, IconButton, field } from "../ui";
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
  // A suggested title that is already a result would only say it twice. Wait
  // for the results, so a suggestion never appears and then goes away.
  const suggestions = isSearching
    ? []
    : autocompleteResults.filter((s) => !searchResults.some((r) => r._id === s._id));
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
        className="fixed inset-0 bg-ink-scrim"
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
        className="relative w-full max-w-xl overflow-hidden rounded-xl border border-ink-line bg-ink-bg shadow-float"
        shouldFilter={false}
      >
        <div className="flex h-12 items-center border-b border-ink-line pl-4 pr-2">
          <Search size={16} className="shrink-0 text-ink-quiet" />
          <Command.Input
            ref={input}
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder="Search notes"
            className="min-w-0 flex-1 px-2 py-3 text-sm text-ink-text outline-none"
          />
          {isSearching && (
            <div
              aria-label="Searching"
              className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-ink-accent border-t-transparent"
            />
          )}
          <Button
            data-testid="search-filters-toggle"
            aria-label="Search filters and saved searches"
            title="Filters and saved searches"
            aria-expanded={filtersOpen}
            aria-controls="search-filters"
            onClick={() => setFiltersOpen((v) => !v)}
            className="ml-2"
            onKeyDown={stop}
          >
            <SlidersHorizontal size={14} /> Filters
            {activeCount > 0 && (
              <span className="rounded-full bg-ink-accent px-2 text-xs text-ink-on-accent">
                {activeCount}
              </span>
            )}
          </Button>
        </div>

        {filtersOpen && (
          <section
            id="search-filters"
            data-testid="search-filters"
            className="max-h-[42vh] space-y-3 overflow-y-auto border-b border-ink-line p-4 sm:max-h-[45vh]"
            onKeyDown={stop}
          >
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
              <label className="col-span-2 sm:col-span-1 min-w-0 text-xs">
                Tags
                <input
                  data-testid="search-filter-tags"
                  value={filters.tags ?? ""}
                  onChange={(e) => update("tags", e.target.value)}
                  list="search-tag-suggestions"
                  placeholder="work, project/alpha"
                  className={`${field} mt-1 w-full`}
                />
                <datalist id="search-tag-suggestions">
                  {tagSuggestions.map((tag) => (
                    <option key={tag} value={tag} />
                  ))}
                </datalist>
              </label>
              <label className="text-xs">
                Modified from
                <input
                  data-testid="search-filter-from"
                  type="date"
                  max="9999-12-30"
                  value={filters.from ?? ""}
                  onChange={(e) => update("from", e.target.value)}
                  className={`${field} mt-1 block w-full`}
                />
              </label>
              <label className="text-xs">
                Through
                <input
                  data-testid="search-filter-through"
                  type="date"
                  max="9999-12-30"
                  value={filters.through ?? ""}
                  onChange={(e) => update("through", e.target.value)}
                  className={`${field} mt-1 block w-full`}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {invalidRange && (
                <p
                  role="alert"
                  data-testid="search-filter-range-warning"
                  className="mr-auto text-xs text-ink-warning-text"
                >
                  “Modified from” must be on or before “Through”.
                </p>
              )}
              {activeCount > 0 && (
                <Button
                  data-testid="search-filter-clear"
                  onClick={() => setFilters(emptyFilters)}
                  onKeyDown={stop}
                >
                  Clear filters
                </Button>
              )}
              {query.trim() && (
                <>
                  <input
                    aria-label="Saved search name"
                    data-testid="saved-query-name"
                    maxLength={80}
                    value={saveName}
                    onChange={(e) => setSaveName(e.target.value)}
                    placeholder="Name this search"
                    className={`${field} flex-1`}
                    onKeyDown={(e) => {
                      stop(e);
                      if (e.key === "Enter") saveCurrent();
                    }}
                  />
                  <Button
                    data-testid="saved-query-save"
                    disabled={!saveName.trim() || !query.trim() || invalidRange}
                    onClick={saveCurrent}
                    onKeyDown={stop}
                  >
                    Save
                  </Button>
                </>
              )}
            </div>
            {storageWarning && (
              <p role="alert" className="text-xs text-ink-warning-text">
                {storageWarning}
              </p>
            )}
            {saved.length > 0 && (
              <div
                className="flex flex-wrap gap-1 border-t border-ink-line pt-3"
                role="group"
                aria-label="Saved searches"
              >
                <span className="w-full text-xs font-semibold text-ink-quiet">
                  Saved searches
                </span>
                {saved.map((item) => (
                  <span
                    key={item.id}
                    className="inline-flex h-7 max-w-full items-center rounded-lg bg-ink-raised pr-0.5 text-xs"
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
                      className="h-7 truncate rounded-lg px-2 hover:text-ink-text"
                      title={`Apply ${item.name}`}
                    >
                      {item.name}
                    </button>
                    <IconButton
                      small
                      data-testid="saved-query-delete"
                      label={`Delete ${item.name}`}
                      onClick={() =>
                        persist(saved.filter((s) => s.id !== item.id))
                      }
                    >
                      <Trash2 size={14} />
                    </IconButton>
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
            <div className="flex items-center gap-1 px-4 pt-2 text-xs text-ink-warning-text">
              <CloudOff size={14} />
              {status.lastError === "Backend unreachable"
                ? "Local server unavailable. Search may fail."
                : "Atlas is offline. Searching by keyword only."}
            </div>
          )}
        {fallbackMessage && !localOnly && (
          <div
            role="status"
            data-testid="search-fallback-message"
            className="px-4 pt-2 text-xs text-ink-warning-text"
          >
            {fallbackMessage}
          </div>
        )}
        {suggestions.length > 0 && (
          <div className="px-4 pt-2">
            <div className="flex flex-wrap gap-1">
              {suggestions.map((r) => (
                <button
                  key={r._id}
                  onKeyDown={stop}
                  onClick={() => handleSelect(r._id)}
                  className="flex h-6 max-w-full items-center rounded-lg bg-ink-raised px-2 text-xs transition-colors hover:bg-ink-selected hover:text-ink-text"
                >
                  <span className="truncate">{r.title}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <Command.List
          aria-disabled={invalidRange}
          className={`max-h-[min(20rem,50vh)] overflow-y-auto p-2 ${invalidRange ? "pointer-events-none opacity-50" : ""}`}
        >
          {query.trim() &&
            !invalidRange &&
            !isSearching &&
            searchResults.length === 0 && (
              <Command.Empty className="p-4 text-center text-sm text-ink-quiet">
                {failed ? "Search unavailable. Try again." : "No results found."}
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
