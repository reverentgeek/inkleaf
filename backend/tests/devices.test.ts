import { test } from "node:test";
import { collection } from "./helpers/collection.js";
import { exerciseDevices } from "./helpers/devices.js";

test("offline edits, competing versions, trash and purge converge across three stores", async () => {
  await exerciseDevices(collection());
});
