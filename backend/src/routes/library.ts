import { Router, Request, Response } from "express";
import type { Router as IRouter } from "express";
import { z } from "zod";
import {
  EXPORT_ID,
  LibraryExportError,
  createExportJob,
  deleteExportJob,
  exportPreflight,
  readExportPage,
} from "../services/library-export.service.js";

// Library archives. Express owns the saved snapshot; the webview owns file
// dialogs, destinations and ZIP handling. Responses carry note bodies, so
// keep them out of HTTP caches and never log them.
const router: IRouter = Router();

const createExport = z.strictObject({ includeTrash: z.boolean() });
const CURSOR = /^\d{1,15}$/;

function sendError(res: Response, error: unknown): boolean {
  if (!(error instanceof LibraryExportError)) return false;
  res
    .status(error.status)
    .json({ error: error.message, code: error.code, ...error.details });
  return true;
}

function exportId(req: Request, res: Response): string | null {
  const { id } = req.params;
  if (typeof id === "string" && EXPORT_ID.test(id)) return id;
  res.status(404).json({
    error: "This export expired or was cancelled. Start the export again.",
    code: "EXPORT_NOT_FOUND",
  });
  return null;
}

router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Read-only: which selected notes are too large to import again. Creates no
// job, so the dialog can ask before the save dialog opens.
router.get("/preflight", (req: Request, res: Response) => {
  const { includeTrash } = req.query;
  if (includeTrash !== "true" && includeTrash !== "false") {
    res.status(400).json({
      error: "Choose whether the export includes Trash.",
      code: "INVALID_REQUEST",
    });
    return;
  }
  res.json(exportPreflight(includeTrash === "true"));
});

router.post("/exports", (req: Request, res: Response) => {
  const body = createExport.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({
      error: "Choose whether the export includes Trash.",
      code: "INVALID_REQUEST",
    });
    return;
  }
  try {
    res.status(201).json(createExportJob(body.data.includeTrash));
  } catch (error) {
    if (!sendError(res, error)) throw error;
  }
});

router.get("/exports/:id", (req: Request, res: Response) => {
  const id = exportId(req, res);
  if (!id) return;
  const { cursor } = req.query;
  if (typeof cursor !== "string" || !CURSOR.test(cursor)) {
    res.status(400).json({ error: "Invalid cursor", code: "INVALID_REQUEST" });
    return;
  }
  try {
    res.json(readExportPage(id, Number(cursor)));
  } catch (error) {
    if (!sendError(res, error)) throw error;
  }
});

router.delete("/exports/:id", (req: Request, res: Response) => {
  const id = exportId(req, res);
  if (!id) return;
  deleteExportJob(id);
  res.status(204).end();
});

export default router;
