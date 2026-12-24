import type { AddressInfo } from "node:net";
import { app } from "./app.js";
import { config } from "./config.js";
import { getSqlite } from "./db/sqlite.js";
import { startLinkIndexer, stopLinkIndexer } from "./services/links.service.js";
import { stopImportParsers } from "./services/library-import.service.js";
import { startSyncLoop } from "./services/sync.service.js";

function start() {
  // The local SQLite store must always be available — initialize it first.
  getSqlite();

  // Listen immediately; the sync loop owns connecting (and reconnecting)
  // to Atlas, so the app works offline from a cold start.
  // Bind to loopback only — the API is unauthenticated and is meant to be
  // reached solely by the local webview, never by other machines on the LAN.
  const server = app.listen(config.port, "127.0.0.1", (error?: NodeJS.ErrnoException) => {
    // Express 5 also calls this when listening fails. Exit, because a backend
    // that can't serve requests must not index or sync a store that another
    // one may be using.
    if (error) {
      console.error(
        error.code === "EADDRINUSE"
          ? `Port ${config.port} is already in use. Another Inkleaf backend may be running. Stop the program using the port, then start Inkleaf again.`
          : `The backend could not listen on port ${config.port}: ${error.message}`,
      );
      process.exit(1);
    }
    // PORT=0 lets the system choose a free port, so report the actual one.
    const { port } = server.address() as AddressInfo;
    console.log(`Backend running on http://localhost:${port}`);

    // The link index is derived from local notes only, so it runs whether or
    // not Atlas is reachable.
    startLinkIndexer();
    startSyncLoop();
  });

  // Stop the link parsers, then let the signal take its default action.
  // Pending link work stays queued in SQLite for the next start.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stopImportParsers();
      const deadline = new Promise((resolve) =>
        setTimeout(resolve, 2000).unref(),
      );
      void Promise.race([stopLinkIndexer(), deadline]).finally(() =>
        process.kill(process.pid, signal),
      );
    });
  }
}

start();
