import { test } from "node:test";
import {
  exerciseDevices,
  exerciseLargeNote,
  exerciseLinkedDevices,
  exerciseRestoredLibrary,
} from "../helpers/devices.js";
import { withAtlas } from "./atlas.js";

for (const [name, exercise] of [
  ["three SQLite stores converge through Atlas", exerciseDevices],
  ["backlinks converge through Atlas without writing the linking notes", exerciseLinkedDevices],
  ["a restored library syncs through Atlas with synthetic vectors", exerciseRestoredLibrary],
  ["a note at the size limit syncs through Atlas with its history", exerciseLargeNote],
] as const)
  test(name, () => withAtlas((notes, _uri, _name, db) => exercise(notes, db)));
