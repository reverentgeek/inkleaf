import { Router, Request, Response } from "express";
import type { Router as IRouter } from "express";
import { z } from "zod";
import * as searchService from "../services/search.service.js";
import type { ModifiedRange } from "../services/search-filter.js";

const router: IRouter = Router();

// UTC instants at SQLite/BSON millisecond precision. Reject duplicate
// parameters (Express represents them as arrays) and impossible dates.
const instant = z.iso
  .datetime()
  .refine((s) => /:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(s))
  .transform((s) => new Date(s));
const filtersSchema = z.object({
  tags: z
    .string()
    .regex(/^[^\u0000-\u001f\u007f]*$/)
    .optional(),
  modifiedFrom: instant.optional(),
  modifiedBefore: instant.optional(),
});

function parseFilters(query: Request["query"]) {
  const input = filtersSchema.safeParse(query);
  if (!input.success) return null;
  const { tags, modifiedFrom: from, modifiedBefore: before } = input.data;
  if (from && before && from >= before) return null;
  const dates: ModifiedRange = { from, before };
  const paths = tags
    ?.split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  return { tags: paths?.length ? [...new Set(paths)] : undefined, dates };
}

router.get("/", async (req: Request, res: Response) => {
  const { q } = req.query;
  if (typeof q !== "string" || !q.trim()) {
    res.status(400).json({ error: "Query parameter 'q' is required" });
    return;
  }
  const filters = parseFilters(req.query);
  if (!filters) {
    res.status(400).json({ error: "Invalid search filters" });
    return;
  }
  const { results, fallback } = await searchService.searchWithContext(
    q,
    filters.tags,
    filters.dates,
  );
  if (fallback) res.set("X-Inkleaf-Search-Fallback", fallback);
  res.json(results);
});

router.get("/autocomplete", async (req: Request, res: Response) => {
  const { q } = req.query;
  const filters = parseFilters(req.query);
  if (!filters) {
    res.status(400).json({ error: "Invalid search filters" });
    return;
  }
  if (typeof q !== "string" || !q.trim()) {
    res.json([]);
    return;
  }
  const results = await searchService.autocompleteNotes(
    q,
    filters.tags,
    filters.dates,
  );
  res.json(results);
});

export default router;
