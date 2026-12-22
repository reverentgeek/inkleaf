import express from "express";
import cors from "cors";
import { errorHandler } from "./middleware/errorHandler.js";
import linksRouter from "./routes/links.js";
import libraryRouter from "./routes/library.js";
import notesRouter from "./routes/notes.js";
import searchRouter from "./routes/search.js";
import semanticRouter from "./routes/semantic.js";
import syncRouter from "./routes/sync.js";

export const app = express();

app.use(
  cors({
    exposedHeaders: ["X-Inkleaf-Search-Fallback"],
    origin: [
      "http://localhost:5173",
      "tauri://localhost",
      "https://tauri.localhost",
    ],
  }),
);
app.use(express.json({ limit: "5mb" }));

app.use("/api/library", libraryRouter);
app.use("/api/notes", notesRouter);
app.use("/api/links", linksRouter);
app.use("/api/search", searchRouter);
app.use("/api/semantic", semanticRouter);
app.use("/api/sync", syncRouter);

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use(errorHandler);
