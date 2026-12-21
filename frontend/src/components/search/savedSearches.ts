import type { SearchFilters } from "../../api/client";

export interface SavedSearch {
  id: string;
  name: string;
  query: string;
  filters: SearchFilters;
}
const KEY = "inkleaf-saved-searches";

// Validate calendar strings independently of the browser's UTC offset.
// Their local midnight is calculated only when the search is run.
function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const date = new Date(value + "T00:00:00Z");
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

function validSavedSearch(value: unknown): value is SavedSearch {
  if (!value || typeof value !== "object") return false;
  const { id, name, query, filters } = value as Partial<SavedSearch>;
  if (
    typeof id !== "string" ||
    !id ||
    typeof name !== "string" ||
    !name.trim() ||
    typeof query !== "string" ||
    !query.trim() ||
    !filters ||
    typeof filters !== "object" ||
    Array.isArray(filters)
  )
    return false;
  const { tags, from, through } = filters;
  return (
    (tags === undefined || typeof tags === "string") &&
    (from === undefined || isDate(from)) &&
    (through === undefined || isDate(through)) &&
    !(from && through && from > through)
  );
}

export function readSavedSearches(): SavedSearch[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter(validSavedSearch) : [];
  } catch {
    return [];
  }
}

export function writeSavedSearches(items: SavedSearch[]): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}
