// Ends a test file that runs too long, and names it. Load it with
// `node --import`. The runner's own --test-timeout doesn't stop a file whose
// setup never finishes.
import { basename } from "node:path";

const minutes = Number(process.env.TEST_FILE_MINUTES ?? 5);
// Only in the process of one test file, not in the runner that waits for all.
if (process.env.NODE_TEST_CONTEXT)
  setTimeout(() => {
    const file = basename(process.argv[1] ?? "unknown file");
    const open = process.getActiveResourcesInfo().join(", ");
    console.error(`Stopped ${file}: still running after ${minutes} minutes. Waiting on: ${open}`);
    process.exit(1);
  }, minutes * 60_000).unref();
