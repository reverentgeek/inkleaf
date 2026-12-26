// Error output. The desktop app keeps the backend's output in a log file that
// people may share, and errors can quote what they failed on: a MongoDB write
// error can hold the whole note, and a JSON error the text it couldn't parse.
let privately = false;

/** From now on, log only what describeError allows. Used by the desktop app. */
export function logPrivately(): void {
  privately = true;
  // Node would print the whole error, including rejections nobody handled.
  process.on("uncaughtException", (error) => {
    logError("The backend stopped unexpectedly:", error);
    process.exit(1);
  });
}

export function logError(what: string, error: unknown): void {
  console.error(what, privately ? describeError(error) : error);
}

const NAME = /^[\w.:-]{1,60}$/;

/**
 * An error's type, codes and stack locations, and the same for its causes.
 * Never its message or other properties.
 */
export function describeError(error: unknown): string {
  const lines: string[] = [];
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const e = current as Error & Record<string, unknown>;
    const details = ["code", "codeName", "errcode", "status"]
      .filter((key) => typeof e[key] === "number" || (typeof e[key] === "string" && NAME.test(e[key])))
      .map((key) => `${key}=${e[key]}`);
    // SQLite's fixed text for the code, such as "database disk image is malformed".
    if (e.code === "ERR_SQLITE_ERROR" && typeof e.errstr === "string") details.push(e.errstr);
    const name = NAME.test(e.name) ? e.name : "Error";
    lines.push(`${depth ? "caused by " : ""}${name}${details.length ? ` (${details.join(", ")})` : ""}`);
    lines.push(...frames(e));
    current = e.cause;
  }
  return lines.join("\n") || `a thrown ${typeof error}`;
}

// The stack starts with the message, which can span lines that look like
// frames, so drop it first and give up if it isn't where it should be.
function frames(error: Error): string[] {
  const stack = String(error.stack ?? "");
  const message = String(error.message);
  const at = stack.indexOf(message);
  if (at < 0) return [];
  return stack
    .slice(at + message.length)
    .split("\n")
    .filter((line) => /^\s+at .*:\d+:\d+\)?$/.test(line))
    .slice(0, 8)
    // Keep the file name and position, not the folders.
    .map((line) => line.replace(/((?:\(|^\s+at (?:async )?))(?:file:\/)?\/.*\//, "$1"));
}
