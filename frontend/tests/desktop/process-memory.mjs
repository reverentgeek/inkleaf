// Resident memory of processes and everything they started.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Every running process, as `pid -> { parent, bytes }`. */
async function processes() {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss="], { maxBuffer: 16 * 1024 * 1024 });
  const all = new Map();
  for (const line of stdout.trim().split("\n")) {
    const [pid, parent, kilobytes] = line.trim().split(/\s+/).map(Number);
    all.set(pid, { parent, bytes: kilobytes * 1024 });
  }
  return all;
}

/**
 * Memory by name for `pids`. Processes they started, such as the parsers
 * Express runs, are added up under `<name> children`, unless listed themselves.
 */
export async function memoryByName(pids) {
  const all = await processes();
  const names = new Map(Object.entries(pids).map(([name, pid]) => [pid, name]));
  const bytes = {};
  for (const [name, pid] of Object.entries(pids)) {
    bytes[name] = all.get(pid)?.bytes ?? 0;
    bytes[`${name} children`] = 0;
  }
  for (const [pid, { parent, bytes: size }] of all) {
    if (names.has(pid)) continue;
    for (let up = parent, depth = 0; up > 1 && depth < 20; up = all.get(up)?.parent ?? 0, depth++)
      if (names.has(up)) {
        bytes[`${names.get(up)} children`] += size;
        break;
      }
  }
  return bytes;
}
