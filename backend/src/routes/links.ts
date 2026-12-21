import { Router, Request, Response } from "express";
import type { Router as IRouter } from "express";
import * as linksService from "../services/links.service.js";

const router: IRouter = Router();

const MAX_LIMIT = 100;
const MAX_OFFSET = 1_000_000;

// Accepts one decimal query value within bounds, else null. Arrays and
// signs, fractions or exponents are rejected rather than coerced.
export function intParam(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,7}$/.test(value)) return null;
  const n = Number(value);
  return n >= min && n <= max ? n : null;
}

// Unbound references and bound references to missing or trashed notes,
// grouped by active source. Includes each source's current and indexed
// versions plus occurrence offsets so an editor can verify before changing.
router.get("/unresolved", (req: Request, res: Response) => {
  const state = req.query.state ?? "all";
  const limit = intParam(req.query.limit, 50, 1, MAX_LIMIT);
  const offset = intParam(req.query.offset, 0, 0, MAX_OFFSET);
  if (
    typeof state !== "string" ||
    !(linksService.UNRESOLVED_STATES as readonly string[]).includes(state)
  ) {
    res.status(400).json({ error: "Invalid state" });
    return;
  }
  if (limit === null || offset === null) {
    res.status(400).json({ error: "Invalid pagination" });
    return;
  }
  res.json(
    linksService.listUnresolved(
      state as linksService.UnresolvedState,
      limit,
      offset,
    ),
  );
});

router.get("/status", (_req: Request, res: Response) => {
  res.json(linksService.getLinkIndexStatus());
});

// Explicit repair: reparse every note in the background.
router.post("/rebuild", (_req: Request, res: Response) => {
  const queued = linksService.rebuildLinkIndex();
  res.status(202).json({ queued, index: linksService.getLinkIndexStatus() });
});

export default router;
