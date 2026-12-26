// The standalone desktop app runs this once, before its backend, to copy an
// existing library to SQLITE_PATH. The last line of output is the result.
import { config } from "./config.js";
import { logError, logPrivately } from "./log.js";
import { copyLibrary, LibraryCopyError } from "./services/library-copy.service.js";

logPrivately();
try {
  console.log(JSON.stringify(await copyLibrary(process.argv[2], config.sqlitePath)));
} catch (error) {
  const known = error instanceof LibraryCopyError;
  if (!known) logError("Library copy failed:", error);
  console.log(
    JSON.stringify({ error: known ? error.message : "Something went wrong while copying the library." }),
  );
  process.exitCode = 1;
}
