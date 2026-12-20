import { Router, Request, Response } from "express";
import type { Router as IRouter } from "express";
import * as searchService from "../services/search.service.js";

const router: IRouter = Router();

router.get("/", async (req: Request, res: Response) => {
  const { q, tags: tagParam } = req.query;
  if (typeof q !== "string" || !q.trim()) {
    res.status(400).json({ error: "Query parameter 'q' is required" });
    return;
  }
  if (tagParam !== undefined && typeof tagParam !== "string") {
    res.status(400).json({ error: "Expected a comma-separated tag list" });
    return;
  }
  const tags = tagParam
    ?.split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const results = await searchService.searchNotes(q, tags);
  res.json(results);
});

router.get("/autocomplete", async (req: Request, res: Response) => {
  const q = req.query.q;
  if (typeof q !== "string" || !q.trim()) {
    res.json([]);
    return;
  }
  const results = await searchService.autocompleteNotes(q);
  res.json(results);
});

export default router;
