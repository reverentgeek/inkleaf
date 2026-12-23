// micromark is superlinear on giant paragraphs and needs several KB of heap
// per block, so untrusted bodies are parsed in a child process with a fixed
// heap. A worker thread here isn't enough: V8 can abort the whole process
// when a worker runs out of memory, despite its resourceLimits.
import { spawn, type ChildProcess } from "node:child_process";

// ES module evaluated in the child. It parses in a worker thread of its own,
// so its main thread can still exit when the server goes away mid-parse.
// --max-old-space-size also sets that worker's heap, and overrides
// resourceLimits.
const OUT_OF_MEMORY_EXIT = 86;
const RELAY = `
import { Worker } from "node:worker_threads";
process.on("disconnect", () => process.exit());
const [source, workerData] = process.argv.slice(1);
const worker = new Worker(source, { eval: true, execArgv: [], workerData });
worker.on("message", (message) => process.send(message));
worker.on("error", (error) => process.exit(error?.code === "ERR_WORKER_OUT_OF_MEMORY" ? ${OUT_OF_MEMORY_EXIT} : 1));
worker.on("exit", () => process.exit(1));
process.on("message", (message) => worker.postMessage(message));
`;

/**
 * Runs `workerSource` (CommonJS) in a child process. Messages pass between
 * this process and the worker unchanged. `workerData` is a string.
 */
export function spawnParser(workerSource: string, workerData: string, heapMb: number): ChildProcess {
  return spawn(
    process.execPath,
    [`--max-old-space-size=${heapMb}`, "--input-type=module", "--eval", RELAY, workerSource, workerData],
    {
      // No credentials or NODE_OPTIONS. Windows can't start without SystemRoot.
      env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced",
    },
  );
}

/** Whether a parser's "exit" event means it ran out of memory. V8 aborts, or the worker ends first. */
export function ranOutOfMemory(code: number | null, signal: NodeJS.Signals | null): boolean {
  // Node exits with 134 where there is no SIGABRT.
  return code === OUT_OF_MEMORY_EXIT || code === 134 || signal === "SIGABRT";
}
