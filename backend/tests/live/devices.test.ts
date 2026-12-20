import { test } from "node:test";
import { exerciseDevices } from "../helpers/devices.js";
import { withAtlas } from "./atlas.js";

test("three SQLite stores converge through Atlas", () =>
  withAtlas(exerciseDevices));
