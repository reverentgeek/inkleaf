import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import {
  LIBRARY_ARCHIVE_LIMITS,
  MAX_ISO_TIME,
  MIN_ISO_TIME,
  IMPORT_BATCH_ENVELOPE_BYTES,
  IMPORT_ENVELOPE_RESERVE_BYTES,
  IMPORT_RESERVE_MARGIN_BYTES,
  type LibraryImportBatch,
  IMPORT_REQUEST_LIMIT_BYTES,
  bodyDigest,
  describeManifestIssue,
  fitsImportRequest,
  importRequestBytes,
  isIsoTimestamp,
  sha256Hex,
  sha256HexFallback,
  verifyNoteBody,
  manifestEntry,
  noteFileStem,
  notePath,
  pathKey,
  serializeManifest,
  utf8ByteLength,
  validateLibraryManifest,
  type LibraryManifest,
} from "../src/index.js";
import { libraryRoundTripFixtures } from "../src/fixtures.js";

const ID = "507f1f77bcf86cd799439011";
const BODY = Buffer.from("# 果樹園\n");
const BODY_SHA = createHash("sha256").update(BODY).digest("hex");
const OTHER = "507f1f77bcf86cd799439012";

test("filename stems preserve Unicode and remove unsafe characters", () => {
  const cases: Array<[string, string]> = [
    ["果樹園", "果樹園"],
    ["", "Untitled"],
    ["   ", "Untitled"],
    ["..", "Untitled"],
    ["a/b\\c:d*e?f\"g<h>i|j", "a b c d e f g h i j"],
    ["Line\r\nbreak\ttab", "Line break tab"],
    [".hidden", "hidden"],
    ["trailing dot.", "trailing dot"],
    ["CON", "_CON"],
    ["con.txt", "_con.txt"],
    ["Com1 .md", "_Com1 .md"],
    ["LPT9", "_LPT9"],
    ["console", "console"],
    ["evil\u202Edm.exe", "evildm.exe"],
    ["Cafe\u0301", "Café"],
  ];
  for (const [title, stem] of cases)
    assert.equal(noteFileStem(title), stem, JSON.stringify(title));
});

test("long stems stop on a grapheme boundary within the byte limit", () => {
  const family = "👩‍👩‍👧";
  const stem = noteFileStem(family.repeat(40));
  assert.ok(utf8ByteLength(stem) <= LIBRARY_ARCHIVE_LIMITS.maxStemBytes);
  assert.equal(stem.length % family.length, 0);
  const latin = noteFileStem("x".repeat(500));
  assert.equal(latin.length, LIBRARY_ARCHIVE_LIMITS.maxStemBytes);
  const path = notePath("界".repeat(200), ID);
  const fileName = path.slice("notes/".length);
  assert.ok(Buffer.byteLength(fileName) <= 255);
  assert.ok(fileName.endsWith(`--${ID}.md`));
});

test("UTF-8 length matches Node for every plane and lone surrogates", () => {
  for (const value of ["", "abc", "é", "果", "😀", "a\ud800b", "\udc00"])
    assert.equal(utf8ByteLength(value), Buffer.byteLength(value), value);
});

test("paths append the full ID and compare case- and normalization-insensitively", () => {
  assert.equal(notePath("果樹園", ID), `notes/果樹園--${ID}.md`);
  assert.throws(() => notePath("x", "../etc"));
  assert.equal(pathKey("notes/Straße"), pathKey("notes/STRASSE"));
  assert.equal(pathKey("notes/Cafe\u0301"), pathKey("notes/CAFÉ"));
});

function manifest(overrides: Partial<LibraryManifest> = {}): LibraryManifest {
  return {
    format: "inkleaf-library",
    version: 1,
    exportedAt: "2026-12-21T12:00:00.000Z",
    includesTrash: false,
    notes: [
      {
        id: ID,
        path: notePath("果樹園", ID),
        bytes: BODY.length,
        sha256: BODY_SHA,
        title: "果樹園",
        tags: ["garden/spring"],
        notebookId: "default",
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-02T00:00:00.000Z",
        deletedAt: null,
      },
    ],
    ...overrides,
  };
}

test("the planned example manifest validates and round-trips through JSON", () => {
  const value = manifest();
  const result = validateLibraryManifest(JSON.parse(serializeManifest(value)));
  assert.deepEqual(result, { ok: true, manifest: value });
  assert.ok(serializeManifest(value).endsWith("}\n"));
});

test("every round-trip fixture produces a valid manifest entry", async () => {
  const digests = await Promise.all(
    libraryRoundTripFixtures.map((f) => bodyDigest(Buffer.from(f.markdown))),
  );
  const notes = libraryRoundTripFixtures.map((fixture, index) =>
    manifestEntry({
      id: index.toString(16).padStart(24, "0"),
      title: fixture.title,
      markdown: fixture.markdown,
      tags: fixture.tags,
      notebookId: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    }, digests[index]),
  );
  assert.equal(validateLibraryManifest(manifest({ notes })).ok, true);
  for (const [index, fixture] of libraryRoundTripFixtures.entries()) {
    assert.equal(notes[index].bytes, Buffer.byteLength(fixture.markdown));
    assert.equal(
      notes[index].sha256,
      createHash("sha256").update(fixture.markdown).digest("hex"),
    );
  }
});

function issues(value: unknown) {
  const result = validateLibraryManifest(value);
  assert.equal(result.ok, false);
  return result.ok ? [] : result.issues.map((i) => `${i.at}: ${i.message}`);
}

test("the validator rejects contract violations with locations", () => {
  const note = manifest().notes[0];
  assert.deepEqual(issues(null), [": must be a JSON object"]);
  assert.deepEqual(issues({ ...manifest(), version: 2 }), [
    "version: is newer than this app supports",
  ]);
  assert.deepEqual(issues({ ...manifest(), format: "zip", extra: 1 }), [
    'format: must be "inkleaf-library"',
    "extra: is not part of format v1",
  ]);
  assert.deepEqual(
    issues(
      manifest({
        exportedAt: "2026-12-21",
        notes: [
          { ...note, deletedAt: "2026-04-03T00:00:00.000Z" },
          { ...note, path: `notes/../x--${ID}.md` },
          // Differs only by case from the first path.
          { ...note, id: OTHER, path: note.path.toUpperCase() },
          {
            ...note,
            id: "507F1F77BCF86CD799439013",
            tags: [1],
            notebookId: "",
            createdAt: "2026-02-30T00:00:00.000Z",
          },
          { ...note, id: OTHER.replace("2", "4"), path: `notes/a/b--${OTHER.replace("2", "4")}.md` },
        ] as never,
      }),
    ),
    [
      "exportedAt: must be an ISO 8601 UTC timestamp",
      "notes[0].deletedAt: must be null when includesTrash is false",
      "notes[1].id: is a duplicate",
      "notes[1].path: must not contain subdirectories or separators",
      "notes[2].path: must be inside notes/",
      "notes[2].path: collides with another path",
      "notes[3].id: must be 24 lowercase hex digits",
      "notes[3].path: collides with another path",
      "notes[3].tags: must be an array of strings",
      "notes[3].notebookId: must be a non-empty string",
      "notes[3].createdAt: must be an ISO 8601 UTC timestamp",
      "notes[4].path: must not contain subdirectories or separators",
    ],
  );
  assert.deepEqual(
    issues(manifest({ notes: [{ ...note, path: `notes/CON--${ID}.md`.replace("CON", "a:b") }] })),
    ["notes[0].path: has an invalid filename stem"],
  );
  assert.deepEqual(
    issues(manifest({ notes: [{ ...note, path: `notes/Cafe\u0301--${ID}.md` }] })),
    ["notes[0].path: must be NFC-normalized"],
  );
});

test("trash markers are valid only when the archive includes Trash", () => {
  const note = { ...manifest().notes[0], deletedAt: "2026-04-03T00:00:00.000Z" };
  assert.equal(
    validateLibraryManifest(manifest({ includesTrash: true, notes: [note] })).ok,
    true,
  );
});

test("reviewer edge cases produce stems that validate", () => {
  const titles = [
    "CON." + "a".repeat(200),
    "nul ." + "b".repeat(150),
    "e\u202E\u0301 note",
    "\u1100\u200E\u1161",
    "\u200E\u0301x",
    "a" + "\u0301".repeat(300),
    "NUL " + "a" + "\u0301".repeat(200),
    "...",
    "Report. . .",
    "👩‍👩‍👧‍👦".repeat(10),
    "lone \ud800 surrogate",
  ];
  for (const title of titles) {
    const result = validateLibraryManifest(
      manifest({ notes: [{ ...manifest().notes[0], title, path: notePath(title, ID) }] }),
    );
    assert.deepEqual(result.ok ? [] : result.issues, [], JSON.stringify(title));
  }
  assert.equal(noteFileStem("CON." + "a".repeat(200)), "_CON." + "a".repeat(95));
  assert.equal(noteFileStem("e\u202E\u0301 note"), "\u00e9 note");
  assert.equal(noteFileStem("\u1100\u200E\u1161"), "\uac00");
  assert.equal(noteFileStem("lone \ud800 surrogate"), "lone \ufffd surrogate");
});

// Seeded so a failure reproduces. Each title mixes fragments chosen to break
// normalization, truncation, trimming and device-name handling.
test("fuzzed hostile titles always produce valid, stable paths", () => {
  let seed = 0x1f2e3d4c;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  };
  const fragments = [
    "CON", "nul", "Com1", "LPT\u00b9", "aux", "conin$", "PRN",
    ".", "..", " ", "  ", "\t", "\r\n", "\u00a0", "\u3000", "\u2028",
    "/", "\\", ":", "*", "?", "\"", "<", ">", "|", "\u0000", "\u001f", "\u007f", "\u0085",
    "\u202e", "\u202a", "\u2066", "\u200e", "\u200f", "\u061c",
    "\u0301", "\u0308", "\u0323", "e", "A", "ß", "ﬁ", "Å", "\u212b",
    "\u1100", "\u1161", "\u11a8", "가", "果樹園", "ябълка", "العربية",
    "👩‍👩‍👧", "🏳️‍🌈", "\u200d", "\ufe0f", "\ud800", "\udc00", "😀",
    "a".repeat(60), "界".repeat(40), "\u0301".repeat(80),
  ];
  for (let n = 0; n < 5000; n++) {
    let title = "";
    const parts = 1 + Math.floor(random() * 12);
    for (let i = 0; i < parts; i++)
      title += fragments[Math.floor(random() * fragments.length)];
    const id = n.toString(16).padStart(24, "0");
    const stem = noteFileStem(title);
    assert.ok(stem.length > 0, JSON.stringify(title));
    assert.ok(
      utf8ByteLength(stem) <= LIBRARY_ARCHIVE_LIMITS.maxStemBytes,
      JSON.stringify(title),
    );
    assert.equal(noteFileStem(stem), stem, JSON.stringify(title));
    const result = validateLibraryManifest(
      manifest({ notes: [{ ...manifest().notes[0], id, title, path: notePath(title, id) }] }),
    );
    assert.deepEqual(result.ok ? [] : result.issues, [], JSON.stringify(title));
  }
});

test("issue descriptions name the note", () => {
  const note = { ...manifest().notes[0], notebookId: "" };
  const result = validateLibraryManifest(manifest({ notes: [note] }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.issues, [
    {
      at: "notes[0].notebookId",
      message: "must be a non-empty string",
      noteId: ID,
      noteTitle: "果樹園",
    },
  ]);
  assert.equal(
    describeManifestIssue(result.issues[0]),
    `“果樹園” (${ID}): notebookId must be a non-empty string`,
  );
  assert.equal(
    describeManifestIssue({ at: "exportedAt", message: "must be an ISO 8601 UTC timestamp" }),
    "exportedAt must be an ISO 8601 UTC timestamp",
  );
});

test("the canonical timestamp range matches toISOString", () => {
  assert.equal(new Date(MIN_ISO_TIME).toISOString(), "0000-01-01T00:00:00.000Z");
  assert.equal(new Date(MAX_ISO_TIME).toISOString(), "9999-12-31T23:59:59.999Z");
  assert.equal(isIsoTimestamp(new Date(MIN_ISO_TIME - 1).toISOString()), false);
  assert.equal(isIsoTimestamp(new Date(MAX_ISO_TIME + 1).toISOString()), false);
});

test("bytes and sha256 are required and well formed", () => {
  const note = manifest().notes[0];
  const { bytes: _b, sha256: _s, ...missing } = note;
  assert.deepEqual(issues(manifest({ notes: [missing as never] })), [
    "notes[0].bytes: must be a non-negative integer",
    "notes[0].sha256: must be 64 lowercase hex digits",
  ]);
  for (const [bytes, sha256] of [
    [-1, BODY_SHA.toUpperCase()],
    [1.5, BODY_SHA.slice(1)],
    ["9", "g".repeat(64)],
    [2 ** 53, null],
  ])
    assert.deepEqual(
      issues(manifest({ notes: [{ ...note, bytes, sha256 } as never] })),
      [
        "notes[0].bytes: must be a non-negative integer",
        "notes[0].sha256: must be 64 lowercase hex digits",
      ],
      JSON.stringify([bytes, sha256]),
    );
});

test("SHA-256 matches node:crypto with and without WebCrypto", async () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 4099, 70_001]) {
    const data = randomBytes(length);
    const expected = createHash("sha256").update(data).digest("hex");
    assert.equal(sha256HexFallback(data), expected, `fallback ${length}`);
    assert.equal(await sha256Hex(data), expected, `WebCrypto ${length}`);
  }
  assert.equal(
    sha256HexFallback(new Uint8Array()),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("verifyNoteBody checks length, then digest, and names the note", async () => {
  const entry = manifest().notes[0];
  assert.equal(await verifyNoteBody(entry, BODY), null);
  assert.deepEqual(await verifyNoteBody(entry, BODY.subarray(1)), {
    at: entry.path,
    message: `has ${BODY.length - 1} bytes, but the manifest lists ${BODY.length}`,
    noteId: ID,
    noteTitle: "果樹園",
  });
  const changed = Buffer.from(BODY);
  changed[0] ^= 1;
  assert.equal(
    (await verifyNoteBody(entry, changed))?.message,
    "doesn’t match the manifest’s SHA-256",
  );
});

test("the import rule counts JSON escaping against the Express limit", () => {
  const record = {
    id: ID,
    title: "Big",
    markdown: "",
    tags: ["a"],
    notebookId: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  const overhead = importRequestBytes(record);
  assert.equal(
    overhead,
    Buffer.byteLength(JSON.stringify(record)) + IMPORT_ENVELOPE_RESERVE_BYTES,
  );
  const room = IMPORT_REQUEST_LIMIT_BYTES - overhead;
  assert.equal(fitsImportRequest({ ...record, markdown: "x".repeat(room) }), true);
  assert.equal(fitsImportRequest({ ...record, markdown: "x".repeat(room + 1) }), false);
  // A line break costs two bytes in JSON, and a control character six.
  assert.equal(fitsImportRequest({ ...record, markdown: "\n".repeat(room / 2) }), room % 2 === 0);
  assert.equal(fitsImportRequest({ ...record, markdown: "\n".repeat(Math.floor(room / 2) + 1) }), false);
  assert.equal(fitsImportRequest({ ...record, markdown: "\u0001".repeat(Math.floor(room / 6) + 1) }), false);
  // Multibyte text counts as UTF-8.
  assert.equal(fitsImportRequest({ ...record, markdown: "果".repeat(Math.floor(room / 3) + 1) }), false);
});

test("verifyNoteBody reports malformed input instead of throwing", async () => {
  const entry = manifest().notes[0];
  const named = { noteId: ID, noteTitle: "果樹園" };
  for (const body of [undefined, null])
    assert.deepEqual(await verifyNoteBody(entry, body), {
      at: entry.path,
      message: "is missing from the archive",
      ...named,
    });
  for (const body of ["# 果樹園\n", [...BODY], BODY.buffer, new Uint16Array(6), {}])
    assert.deepEqual(await verifyNoteBody(entry, body), {
      at: entry.path,
      message: "must be read as bytes",
      ...named,
    });
  for (const bytes of [1.5, 2 ** 53, -1, "12", null, undefined, Number.NaN])
    assert.deepEqual(
      await verifyNoteBody({ ...entry, bytes } as never, BODY),
      { at: `${entry.path}#bytes`, message: "must be a non-negative integer", ...named },
      String(bytes),
    );
  for (const sha256 of [entry.sha256.toUpperCase(), "", undefined])
    assert.equal(
      (await verifyNoteBody({ ...entry, sha256 } as never, BODY))?.message,
      "must be 64 lowercase hex digits",
    );
  // A garbage entry still yields an issue, without a note name.
  assert.deepEqual(await verifyNoteBody({} as never, BODY), {
    at: "#bytes",
    message: "must be a non-negative integer",
  });
  // Plain Uint8Array and Buffer views both verify.
  assert.equal(await verifyNoteBody(entry, new Uint8Array(BODY)), null);
  assert.equal(
    await verifyNoteBody(entry, Buffer.concat([Buffer.from("xx"), BODY]).subarray(2)),
    null,
  );
});

test("the validator bounds bytes per note and in total before decompressing", () => {
  const max = LIBRARY_ARCHIVE_LIMITS.maxBodyBytes;
  const note = manifest().notes[0];
  const valid = (value: unknown) => validateLibraryManifest(value).ok;
  assert.ok(valid(manifest({ notes: [{ ...note, bytes: max }] })));
  assert.deepEqual(issues(manifest({ notes: [{ ...note, bytes: max + 1 }] })), [
    `notes[0].bytes: must be at most ${max} bytes`,
  ]);
  const second = {
    ...note,
    id: "507f1f77bcf86cd799439012",
    path: notePath("果樹園", "507f1f77bcf86cd799439012"),
  };
  assert.ok(
    valid(manifest({ notes: [{ ...note, bytes: max / 2 }, { ...second, bytes: max / 2 }] })),
  );
  assert.deepEqual(
    issues(manifest({ notes: [{ ...note, bytes: max / 2 }, { ...second, bytes: max / 2 + 1 }] })),
    [`notes: must total at most ${max} bytes of Markdown`],
  );
  // Too many entries stops validation before any entry is inspected.
  const many = Array.from({ length: LIBRARY_ARCHIVE_LIMITS.maxNotes + 1 }, () => ({}));
  assert.deepEqual(issues(manifest({ notes: many as never })), [
    `notes: must list at most ${LIBRARY_ARCHIVE_LIMITS.maxNotes} notes`,
  ]);
});

test("the import reserve is the one-note batch envelope plus a small margin", () => {
  const record = {
    id: ID,
    title: "Title \"q\"\n",
    markdown: "Body\n\twith \u0001 escapes 果",
    tags: ["a/b", "кирилица"],
    notebookId: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: "2026-01-03T00:00:00.000Z",
  };
  assert.equal(IMPORT_BATCH_ENVELOPE_BYTES, 106);
  assert.equal(IMPORT_RESERVE_MARGIN_BYTES, 64);
  assert.equal(IMPORT_ENVELOPE_RESERVE_BYTES, 170);
  // The largest valid batch for this note, serialized exactly.
  const batch: LibraryImportBatch = {
    notes: [{ ...record, bytes: LIBRARY_ARCHIVE_LIMITS.maxBodyBytes, sha256: "f".repeat(64) }],
  };
  assert.equal(
    Buffer.byteLength(JSON.stringify(batch)) + IMPORT_RESERVE_MARGIN_BYTES,
    importRequestBytes(record),
  );
  // Inkleaf's own save request carries fewer fields, so a note saved just
  // under the limit can still be flagged. The gap doesn't depend on the body.
  const save = (r: typeof record) =>
    Buffer.byteLength(
      JSON.stringify({
        title: r.title,
        markdown: r.markdown,
        tags: r.tags,
        notebookId: r.notebookId,
        expectedUpdatedAt: r.updatedAt,
      }),
    );
  const gap = importRequestBytes(record) - save(record);
  assert.equal(gap, importRequestBytes({ ...record, markdown: "x".repeat(9999) }) - save({ ...record, markdown: "x".repeat(9999) }));
  assert.equal(gap, 272);
});
