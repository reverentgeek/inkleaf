import express, { Router, Request, Response } from "express";
import type { Router as IRouter } from "express";
import { z } from "zod";
import {
  IMPORT_BATCH_MAX_NOTES,
  IMPORT_CHUNK_BYTES,
  IMPORT_ID,
  IMPORT_MAX_TARGETS,
  IMPORT_PREVIEW_MAX_NOTES,
  LIBRARY_ARCHIVE_LIMITS,
  MAX_NOTE_BYTES,
  isIsoTimestamp,
  isNoteId,
} from "@inkleaf/library-archive";
import {
  LibraryImportError,
  cancelImport,
  commitImport,
  createImportJob,
  importStatus,
  previewImport,
  stageBatch,
  stageChunk,
  stageNoteHeader,
} from "../services/library-import.service.js";
import {
  EXPORT_ID,
  LibraryExportError,
  createExportJob,
  deleteExportJob,
  readExportPage,
} from "../services/library-export.service.js";

// Library archives. Express owns the saved snapshot; the webview owns file
// dialogs, destinations and ZIP handling. Responses carry note bodies, so
// keep them out of HTTP caches and never log them.
const router: IRouter = Router();

const createExport = z.strictObject({ includeTrash: z.boolean() });
const CURSOR = /^\d{1,15}$/;

function sendError(res: Response, error: unknown): boolean {
  if (!(error instanceof LibraryExportError || error instanceof LibraryImportError))
    return false;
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

// --- Import ------------------------------------------------------------------
//
// Preview compares metadata with the library and writes nothing. After the
// user confirms, a job with a client-generated ID receives JSON batches and,
// for bodies too large for one JSON request, 1 MiB binary chunks. The commit
// verifies everything and inserts all notes in one transaction.

const noteId = z.string().refine(isNoteId);
const isoTime = z.string().refine(isIsoTimestamp);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const headerFields = {
  id: noteId,
  title: z.string(),
  tags: z.array(z.string()),
  notebookId: z.string().min(1),
  createdAt: isoTime,
  updatedAt: isoTime,
  deletedAt: isoTime.nullable(),
  bytes: z.number().int().min(0).max(MAX_NOTE_BYTES),
  sha256,
};
const previewRequest = z.strictObject({
  notes: z
    .array(
      z.strictObject({
        ...headerFields,
        targets: z.array(noteId).max(IMPORT_MAX_TARGETS),
      }),
    )
    .min(1)
    .max(IMPORT_PREVIEW_MAX_NOTES),
});
const jobEntry = z
  .strictObject({
    id: noteId,
    action: z.enum(["import", "reuse"]),
    fingerprint: sha256,
    bytes: z.number().int().min(0).max(MAX_NOTE_BYTES),
    upload: z.enum(["batch", "chunks"]).nullable(),
    observed: z.strictObject({
      status: z.enum(["new", "exact", "divergent"]),
      localId: noteId.nullable(),
      localUpdatedAt: isoTime.nullable(),
      placeholder: noteId.nullable(),
    }),
  })
  .refine(
    (e) =>
      (e.observed.localId === null) === (e.observed.localUpdatedAt === null) &&
      (e.observed.status === "new") === (e.observed.localId === null) &&
      (e.observed.placeholder === null || e.observed.status === "new") &&
      (e.action === "import"
        ? e.upload === "batch" || (e.upload === "chunks" && e.bytes > 0)
        : e.upload === null && e.observed.status === "exact"),
  );
const jobRequest = z.strictObject({
  id: z.string().regex(IMPORT_ID),
  exportedAt: isoTime,
  receiptSeq: z.number().int().min(0),
  entries: z.array(jobEntry).min(1).max(LIBRARY_ARCHIVE_LIMITS.maxNotes),
});
const batchRequest = z.strictObject({
  notes: z
    .array(z.strictObject({ ...headerFields, markdown: z.string() }))
    .min(1)
    .max(IMPORT_BATCH_MAX_NOTES),
});
const headerRequest = z.strictObject(headerFields);
const INDEX = /^\d{1,6}$/;

function importId(req: Request, res: Response): string | null {
  const { id } = req.params;
  if (typeof id === "string" && IMPORT_ID.test(id)) return id;
  res.status(404).json({
    error: "This import expired or was cancelled. Start the import again.",
    code: "IMPORT_NOT_FOUND",
  });
  return null;
}

const invalid = (res: Response) =>
  res.status(400).json({ error: "Invalid import request", code: "INVALID_REQUEST" });

// Only the chunk route accepts raw bytes, at most one chunk.
const rawChunk = express.raw({
  type: "application/octet-stream",
  limit: IMPORT_CHUNK_BYTES,
});

async function handle(res: Response, work: () => Promise<unknown> | unknown, status = 200) {
  try {
    const result = await work();
    if (result === undefined) res.status(204).end();
    else res.status(status).json(result);
  } catch (error) {
    if (!sendError(res, error)) throw error;
  }
}

router.post("/imports/preview", async (req: Request, res: Response) => {
  const body = previewRequest.safeParse(req.body);
  if (!body.success) return void invalid(res);
  await handle(res, () => previewImport(body.data.notes));
});

router.post("/imports", async (req: Request, res: Response) => {
  const body = jobRequest.safeParse(req.body);
  if (!body.success) return void invalid(res);
  await handle(res, () => createImportJob(body.data), 201);
});

router.get("/imports/:id", async (req: Request, res: Response) => {
  const id = importId(req, res);
  if (id) await handle(res, () => importStatus(id));
});

router.put("/imports/:id/batches/:number", async (req: Request, res: Response) => {
  const id = importId(req, res);
  if (!id) return;
  const number = req.params.number;
  const body = batchRequest.safeParse(req.body);
  if (typeof number !== "string" || !INDEX.test(number) || !body.success)
    return void invalid(res);
  await handle(res, () => stageBatch(id, Number(number), body.data.notes));
});

router.put("/imports/:id/notes/:noteId", async (req: Request, res: Response) => {
  const id = importId(req, res);
  if (!id) return;
  const body = headerRequest.safeParse(req.body);
  if (!body.success || body.data.id !== req.params.noteId) return void invalid(res);
  await handle(res, async () => {
    await stageNoteHeader(id, body.data);
    return { ok: true };
  });
});

router.put(
  "/imports/:id/notes/:noteId/chunks/:index",
  rawChunk,
  async (req: Request, res: Response) => {
    const id = importId(req, res);
    if (!id) return;
    const { noteId: note, index } = req.params;
    if (
      typeof note !== "string" ||
      !isNoteId(note) ||
      typeof index !== "string" ||
      !INDEX.test(index) ||
      !Buffer.isBuffer(req.body)
    )
      return void invalid(res);
    const data = req.body;
    await handle(res, () => {
      stageChunk(id, note, Number(index), data);
      return { ok: true };
    });
  },
);

router.post("/imports/:id/commit", async (req: Request, res: Response) => {
  const id = importId(req, res);
  if (id) await handle(res, () => commitImport(id));
});

router.delete("/imports/:id", (req: Request, res: Response) => {
  const id = importId(req, res);
  if (!id) return;
  cancelImport(id);
  res.status(204).end();
});

export default router;
