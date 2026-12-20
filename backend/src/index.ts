import { app } from "./app.js";
import { config } from "./config.js";
import { getSqlite } from "./db/sqlite.js";
import { startSyncLoop } from "./services/sync.service.js";

function start() {
  // The local SQLite store must always be available — initialize it first.
  getSqlite();

  // Listen immediately; the sync loop owns connecting (and reconnecting)
  // to Atlas, so the app works offline from a cold start.
  // Bind to loopback only — the API is unauthenticated and is meant to be
  // reached solely by the local webview, never by other machines on the LAN.
  app.listen(config.port, "127.0.0.1", () => {
    console.log(`Backend running on http://localhost:${config.port}`);
  });

  startSyncLoop();
}

start();
