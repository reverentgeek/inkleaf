import { useEffect, useState } from "react";
import {
  api,
  type SearchResult,
  type SearchFilters,
  type AutocompleteResult,
} from "../api/client";

// Each query owns both requests. Cleanup also invalidates completions that
// arrived while the next query was still waiting for its debounce timer.
export function useSearch(
  query: string,
  { tags, from, through }: SearchFilters = {},
) {
  const [fallbackMessage, setFallbackMessage] = useState<string>();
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
    setFallbackMessage(undefined);
    setIsSearching(!!query.trim());
    if (!query.trim()) return;

    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      const filters = { tags, from, through };
      api.search
        .query(query, filters, signal)
        .then(({ results, fallbackMessage }) => {
          if (signal.aborted) return;
          setSearchResults(results);
          setFallbackMessage(fallbackMessage);
        })
        .catch(() => {
          if (!signal.aborted) setFailed(true);
        })
        .finally(() => {
          if (!signal.aborted) setIsSearching(false);
        });
      api.search
        .autocomplete(query, filters, signal)
        .then((results) => {
          if (!signal.aborted) setAutocompleteResults(results);
        })
        .catch(() => {}); // Suggestions are optional.
    }, 200);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, tags, from, through]);

  return {
    searchResults,
    autocompleteResults,
    isSearching,
    failed,
    fallbackMessage,
  };
}
