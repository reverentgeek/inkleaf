import { Request, Response, NextFunction } from "express";

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if ("type" in err && err.type === "entity.too.large") {
    res.status(413).json({ error: "Note exceeds the 5 MB request limit" });
    return;
  }
  if ("type" in err && err.type === "entity.parse.failed") {
    res.status(400).json({ error: "Invalid JSON" });
    return;
  }

  console.error("Error:", err.message);
  console.error(err.stack);

  // Keep driver/Atlas details (hostnames, cluster names, credentials in
  // connection errors) out of the response body — the full error is logged.
  res.status(500).json({
    error: "Internal server error",
  });
}
