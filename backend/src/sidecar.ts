// Entry point when the desktop app runs the backend. The app holds the other
// end of stdin, so it closes when the app quits, even after a crash.
const stop = () => process.kill(process.pid, "SIGTERM");
process.stdin.once("end", stop).once("error", stop).resume();
await import("./index.js");
