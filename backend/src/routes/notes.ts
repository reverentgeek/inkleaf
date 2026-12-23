import express, { Router, Request, Response, NextFunction } from "express";
import type { Router as IRouter } from "express";
import { z } from "zod";
import {
  MAX_NOTE_BYTES,
  MAX_NOTE_METADATA_BYTES,
  NOTE_REQUEST_CONTENT_TYPE,
  decodeNoteRequest,
} from "@inkleaf/library-archive";
import * as notesService from "../services/notes.service.js";
import { parseTags } from "../db/sqlite.js";
import * as revisionsService from "../services/revisions.service.js";
import {
  DEFAULT_BACKLINK_LIMIT,
  MAX_BACKLINK_LIMIT,
  getNoteLinks,
  noteIdParam,
} from "../services/links.service.js";
import { intParam } from "./links.js";
import {
  createLinkedNote,
  isOperationId,
} from "../services/link-create.service.js";

const router: IRouter = Router();

const fields = z.object({
  title: z.string().optional(),
  markdown: z.string().optional(),
  tags: z.array(z.string()).optional(),
  notebookId: z.string().optional(),
});
const updateFields = fields.extend({
  expectedUpdatedAt: z.iso.datetime().optional(),
});

// A save or create whose JSON would exceed the 5 MB JSON limit arrives as
// one line of JSON metadata, a line feed and the exact UTF-8 body
// (NOTE_REQUEST_CONTENT_TYPE). Only these two routes accept it, with their
// own limit: a note of up to MAX_NOTE_BYTES plus its metadata. The result
// goes through exactly the same validation and service call as JSON.
const rawNote = express.raw({
  type: NOTE_REQUEST_CONTENT_TYPE,
  limit: MAX_NOTE_BYTES + MAX_NOTE_METADATA_BYTES + 1,
});
function noteBody(req: Request, res: Response, next: NextFunction) {
  rawNote(req, res, (error?: unknown) => {
    if (error) return next(error);
    if (!req.is(NOTE_REQUEST_CONTENT_TYPE)) return next();
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: "Invalid note request" });
      return;
    }
    const decoded = decodeNoteRequest(req.body);
    if (!decoded.ok) {
      res
        .status(decoded.error === "note too large" ? 413 : 400)
        .json({
          error:
            decoded.error === "note too large"
              ? "Note exceeds the 8 MB limit"
              : "Invalid note request",
          code: decoded.error === "note too large" ? "TOO_LARGE" : "INVALID_REQUEST",
        });
      return;
    }
    if ("markdown" in decoded.metadata) {
      res.status(400).json({ error: "Invalid note request" });
      return;
    }
    req.body = { ...decoded.metadata, markdown: decoded.markdown };
    next();
  });
}

router.get("/", async (req: Request, res: Response) => {
  const { notebookId } = req.query;
  if (notebookId !== undefined && typeof notebookId !== "string") {
    res.status(400).json({ error: "Invalid notebook ID" });
    return;
  }
  const notes = await notesService.listNotes(notebookId);
  res.json(notes);
});

router.get("/trash", async (_req: Request, res: Response) => {
  const notes = await notesService.listTrash();
  res.json(notes);
});

router.delete("/trash", async (_req: Request, res: Response) => {
  const ids = await notesService.emptyTrash();
  res.json({ success: true, purged: ids.length, ids });
});

router.get("/:id", async (req: Request, res: Response) => {
  const note = await notesService.getNoteById(req.params.id as string);
  if (!note) {
    res.status(404).json({ error: "Note not found" });
    return;
  }
  res.json(note);
});

// Outgoing links, a page of grouped backlinks (backlinkLimit, backlinkOffset)
// and indexing status from the local index. Trashed and missing notes return
// 404, like GET /:id.
router.get("/:id/links", (req: Request, res: Response) => {
  const id = noteIdParam(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid note ID" });
    return;
  }
  const backlinkLimit = intParam(
    req.query.backlinkLimit,
    DEFAULT_BACKLINK_LIMIT,
    1,
    MAX_BACKLINK_LIMIT,
  );
  const backlinkOffset = intParam(req.query.backlinkOffset, 0, 0, 1_000_000);
  if (backlinkLimit === null || backlinkOffset === null) {
    res.status(400).json({ error: "Invalid pagination" });
    return;
  }
  const links = getNoteLinks(id, { backlinkLimit, backlinkOffset });
  if (!links) {
    res.status(404).json({ error: "Note not found" });
    return;
  }
  res.json(links);
});

// Create a note and bind one link token of this source to it, atomically.
// `operationId` makes retries safe: the same request returns the committed
// IDs, and a different request under the same ID is rejected.
const createLinkFields = z.object({
  operationId: z.string().refine(isOperationId),
  expectedUpdatedAt: z.iso.datetime(),
  start: z.number().int().min(0),
  end: z.number().int().min(0),
  expected: z.string().min(1).max(100_000),
  title: z.string().max(1000).refine((t) => t.trim().length > 0),
  label: z.string().max(1000).optional(),
  replayOnly: z.boolean().optional(),
});

router.post("/:id/links/create", async (req: Request, res: Response) => {
  const id = noteIdParam(req.params.id);
  const input = createLinkFields.safeParse(req.body);
  if (!id || !input.success || input.data.end <= input.data.start) {
    res.status(400).json({ error: "Invalid link creation request" });
    return;
  }
  const result = await createLinkedNote(id, input.data);
  switch (result.status) {
    case "created":
    case "replayed":
      res.status(result.status === "created" ? 201 : 200).json(result);
      return;
    case "not-found":
      res.status(404).json({ error: "Note not found", code: "NOT_FOUND" });
      return;
    case "not-committed":
      res.status(404).json({
        error: "No earlier request with this operation ID was committed.",
        code: "NOT_COMMITTED",
      });
      return;
    case "conflict":
      res.status(409).json({
        error:
          result.reason === "token"
            ? "The link changed since you chose it."
            : "The note changed since you opened it.",
        code: result.reason === "token" ? "TOKEN_CHANGED" : "VERSION_CHANGED",
      });
      return;
    case "operation-mismatch":
      res.status(409).json({
        error: "This operation ID was already used for a different request.",
        code: "OPERATION_MISMATCH",
      });
      return;
    case "not-a-link":
      res.status(400).json({ error: "The range is not a note link.", code: "NOT_A_LINK" });
      return;
    case "too-large":
      res.status(413).json({ error: "The note is too large to check its links.", code: "TOO_LARGE" });
      return;
  }
});

router.get("/:id/revisions", async (req: Request, res: Response) => {
  if (!(await notesService.getNoteById(req.params.id as string))) {
    res.status(404).json({ error: "Note not found" });
    return;
  }
  res.json(
    revisionsService
      .listRevisions(req.params.id as string)
      .map(revisionsService.revisionSummary),
  );
});

router.get("/:id/revisions/:revisionId", (req: Request, res: Response) => {
  const revision = revisionsService.getRevision(
    req.params.id as string,
    req.params.revisionId as string,
  );
  if (!revision) {
    res.status(404).json({ error: "Revision not found" });
    return;
  }
  res.json({
    ...revisionsService.revisionSummary(revision),
    markdown: revision.markdown,
    tags: parseTags(revision.tags),
    notebookId: revision.notebook_id,
  });
});

router.post(
  "/:id/revisions/:revisionId/restore",
  async (req: Request, res: Response) => {
    const input = z
      .object({
        mode: z.enum(["copy", "replace"]).default("copy"),
        expectedUpdatedAt: z.iso.datetime().optional(),
      })
      .safeParse(req.body);
    if (
      !input.success ||
      (input.data.mode === "replace" && !input.data.expectedUpdatedAt)
    ) {
      res.status(400).json({ error: "Invalid revision restore" });
      return;
    }
    const note = await notesService.restoreRevision(
      req.params.id as string,
      req.params.revisionId as string,
      input.data.mode,
      input.data.expectedUpdatedAt,
    );
    if (note === "conflict") {
      res.status(409).json({ error: "The note changed since you opened it." });
      return;
    }
    if (!note) {
      res.status(404).json({ error: "Revision or note not found" });
      return;
    }
    res.json(note);
  },
);

router.post("/", noteBody, async (req: Request, res: Response) => {
  const input = fields.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ error: "Invalid note fields" });
    return;
  }
  const {
    title = "",
    markdown = "",
    tags = [],
    notebookId = "default",
  } = input.data;
  const note = await notesService.createNote({
    title,
    markdown,
    tags,
    notebookId,
  });
  res.status(201).json(note);
});

router.put("/:id", noteBody, async (req: Request, res: Response) => {
  const input = updateFields.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ error: "Invalid note update" });
    return;
  }
  const { expectedUpdatedAt, ...patch } = input.data;
  if (!Object.keys(patch).length) {
    res.status(400).json({ error: "No note fields to update" });
    return;
  }
  const note = await notesService.updateNote(
    req.params.id as string,
    patch,
    expectedUpdatedAt,
  );
  if (note === "conflict") {
    res.status(409).json({ error: "The note changed since you opened it." });
    return;
  }
  if (!note) {
    res.status(404).json({ error: "Note not found" });
    return;
  }
  res.json(note);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const deleted = await notesService.deleteNote(req.params.id as string);
  if (!deleted) {
    res.status(404).json({ error: "Note not found" });
    return;
  }
  res.json({ success: true });
});

router.post("/:id/restore", async (req: Request, res: Response) => {
  const note = await notesService.restoreNote(req.params.id as string);
  if (!note) {
    res.status(404).json({ error: "Note not found in trash" });
    return;
  }
  res.json(note);
});

router.delete("/:id/permanent", async (req: Request, res: Response) => {
  const purged = await notesService.purgeNote(req.params.id as string);
  if (!purged) {
    res.status(404).json({ error: "Note not found in trash" });
    return;
  }
  res.json({ success: true });
});

export default router;
