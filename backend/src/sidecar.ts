// Entry point when the desktop app runs the backend. The app holds the other
// end of stdin, so it closes when the app quits, even after a crash.
import { config } from "./config.js";
import { logPrivately } from "./log.js";
import { isEmptyLibrary } from "./services/library-copy.service.js";

logPrivately();
const stop = () => process.kill(process.pid, "SIGTERM");
process.stdin.once("end", stop).once("error", stop).resume();

// An unreadable library isn't empty. Opening it below reports the error.
function empty(): boolean {
  try {
    return isEmptyLibrary(config.sqlitePath);
  } catch {
    return false;
  }
}

// The app asks at launch, to offer copying an existing library first.
if (process.env.INKLEAF_REPORT_EMPTY && empty()) {
  // sidecar.rs waits for this line.
  console.log("The library is empty");
  process.exit();
}
await import("./index.js");
