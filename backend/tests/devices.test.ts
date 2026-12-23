import { test } from "node:test";
import { collection, database } from "./helpers/collection.js";
import {
  exerciseDevices,
  exerciseLargeNote,
  exerciseLinkedDevices,
  exerciseRestoredLibrary,
} from "./helpers/devices.js";

// Each scenario runs without a history database, as on a deployment where
// only notes sync, and again with an in-memory one. tests/live runs the same
// scenarios against Atlas Local.
for (const [name, exercise] of [
  ["offline edits, competing versions, trash and purge converge across three stores", exerciseDevices],
  ["renames, trash and purges reach backlinks without writing the linking notes", exerciseLinkedDevices],
  ["a restored library syncs, gets vectors and arrives linked on other devices", exerciseRestoredLibrary],
  ["a note at the size limit syncs with its history", exerciseLargeNote],
] as const) {
  test(name, async () => {
    await exercise(collection());
  });
  test(name + ", with history", async () => {
    const notes = collection();
    await exercise(notes, database(notes));
  });
}
