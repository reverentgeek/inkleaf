import { useEffect, useState } from "react";
import { api, type SearchResult, type AutocompleteResult } from "../api/client";

// Each query owns both requests. Cleanup also invalidates completions that
// arrived while the next query was still waiting for its debounce timer.
export function useSearch(query: string) {
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [autocompleteResults, setAutocompleteResults] = useState<
    AutocompleteResult[]
  >([]);
  const [isSearching, setIsSearching] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setSearchResults([]);
    setAutocompleteResults([]);
    setFailed(false);
    setIsSearching(!!query.trim());
    if (!query.trim()) return;

    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      api.search
        .query(query, undefined, signal)
        .then((results) => {
          if (!signal.aborted) setSearchResults(results);
        })
        .catch(() => {
          if (!signal.aborted) setFailed(true);
        })
        .finally(() => {
          if (!signal.aborted) setIsSearching(false);
        });
      api.search
        .autocomplete(query, signal)
        .then((results) => {
          if (!signal.aborted) setAutocompleteResults(results);
        })
        .catch(() => {}); // Suggestions are optional.
    }, 200);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  return { searchResults, autocompleteResults, isSearching, failed };
}
