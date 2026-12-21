import assert from "node:assert/strict";
import { test } from "node:test";
import { NOTE_LINK_PARSER_VERSION, parseNoteLinks } from "@inkleaf/note-links";
import {
  ORCHARD_PEARS,
  evaluateFixtures,
  fixtureMismatches,
  noteLinkFixtures,
  orchardLibrary,
} from "@inkleaf/note-links/fixtures";

// Proves the backend runtime (tsx) and its NodeNext type check
// (tsconfig.scripts.json) both resolve the shared workspace package.
test("the backend resolves the shared note-link parser", () => {
  assert.equal(NOTE_LINK_PARSER_VERSION, 1);
  for (const fixture of noteLinkFixtures)
    assert.deepEqual(fixtureMismatches(fixture), [], fixture.name);
  const log = orchardLibrary[2].markdown;
  assert.deepEqual(
    parseNoteLinks(log).map((o) => o.targetId),
    [ORCHARD_PEARS, ORCHARD_PEARS, null],
  );
  assert.equal(evaluateFixtures().parserVersion, NOTE_LINK_PARSER_VERSION);
});
