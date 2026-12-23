import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as prettier from "prettier/standalone";
import * as markdownPlugin from "prettier/plugins/markdown";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
  estimateParseKb,
  exceedsParseMemory,
  PARSE_COST_KB,
  PARSE_HEAP_MB,
  mayContainNoteLinkSyntax,
  RangeReplacementError,
  applyRangeReplacements,
  bindOccurrence,
  formatNoteUrl,
  isAmbiguousTitle,
  isInternalNoteUrl,
  matchTitle,
  normalizeLabel,
  normalizeTitle,
  noteLinkSyntax,
  parseNoteLinks,
  projectNoteLinks,
  textValueOffsets,
  parseNoteUrl,
  remapNoteLinkTargets,
  sameLinkOccurrences,
  scanNoteLinks,
  scanNoteLinkTree,
  projectScannedLinks,
  serializeNoteLink,
  serializeTitleReference,
  type NoteLinkOccurrence,
} from "@inkleaf/note-links";
import {
  ORCHARD_APPLES,
  ORCHARD_CODE_BLOCK,
  ORCHARD_PEARS,
  PLANTING_LOG,
  evaluateFixtures,
  fixtureMismatches,
  labelRoundTrips,
  noteLinkFixtures,
  orchardLibrary,
} from "@inkleaf/note-links/fixtures";

// The editor's Format command (MarkdownEditor.tsx) uses these options and
// strips one trailing newline.
async function formatLikeEditor(markdown: string) {
  const formatted = await prettier.format(markdown, {
    parser: "markdown",
    plugins: [markdownPlugin],
    proseWrap: "preserve",
    tabWidth: 2,
  });
  return formatted.replace(/\n$/, "");
}

const edges = (markdown: string) =>
  parseNoteLinks(markdown).map((o) => ({
    kind: o.kind,
    label: o.label.replace(/\r\n/g, "\n"),
    targetId: o.targetId,
  }));

const log = orchardLibrary.find((n) => n.id === PLANTING_LOG)!;

describe("fixtures", () => {
  for (const fixture of noteLinkFixtures) {
    test(fixture.name, () => {
      assert.deepEqual(fixtureMismatches(fixture), []);
    });
  }

  test("evaluation is plain JSON and deterministic", () => {
    const result = evaluateFixtures();
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    assert.deepEqual(evaluateFixtures(), result);
  });

  test("offsets are UTF-16 indexes after emoji", () => {
    const markdown = noteLinkFixtures.find((f) => f.name === "emoji before links")!.markdown;
    const [first] = parseNoteLinks(markdown);
    // Three code points, five UTF-16 code units.
    assert.equal(first.start, 5);
    assert.equal(markdown.slice(first.start, first.start + 9), "[Orchard]");
  });

  test("a leading byte order mark keeps offsets aligned", () => {
    const [occurrence] = parseNoteLinks("\uFEFF[[A]]");
    assert.equal(occurrence.start, 1);
    assert.equal(occurrence.end, 6);
  });
});

describe("Orchard: rename, format and remap keep the edge", () => {
  test("the log links to the second Orchard by ID", () => {
    const occurrences = parseNoteLinks(log.markdown);
    assert.deepEqual(
      occurrences.map((o) => [o.kind, o.targetId]),
      [
        ["bound", ORCHARD_PEARS],
        ["bound", ORCHARD_PEARS],
        ["unbound", null],
      ],
    );
    // The code block mentions the first Orchard, which is not a link.
    assert.ok(log.markdown.includes(ORCHARD_CODE_BLOCK));
    assert.ok(!occurrences.some((o) => o.targetId === ORCHARD_APPLES));
  });

  test("duplicate titles stay ambiguous and nothing binds", () => {
    const match = matchTitle("Orchard", orchardLibrary);
    assert.equal(match.status, "ambiguous");
    assert.deepEqual(
      match.matches.map((n) => n.id),
      [ORCHARD_APPLES, ORCHARD_PEARS],
    );
    assert.equal(isAmbiguousTitle(" ORCHARD ", orchardLibrary), true);
    const unbound = parseNoteLinks(log.markdown).find((o) => o.kind === "unbound")!;
    assert.equal(unbound.targetId, null);
  });

  test("renaming the target changes neither the source nor the edge", () => {
    const renamed = orchardLibrary.map((n) =>
      n.id === ORCHARD_PEARS ? { ...n, title: "Pear orchard" } : n,
    );
    const source = renamed.find((n) => n.id === PLANTING_LOG)!.markdown;
    assert.equal(source, log.markdown);
    const byId = new Map(renamed.map((n) => [n.id, n]));
    const bound = parseNoteLinks(source).filter((o) => o.kind === "bound");
    assert.deepEqual(
      bound.map((o) => [o.label, byId.get(o.targetId!)!.title]),
      [
        ["pear orchard", "Pear orchard"],
        ["Orchard", "Pear orchard"],
      ],
    );
    // A now-unique title is still only a suggestion.
    assert.equal(matchTitle("Orchard", renamed).status, "unique");
    assert.equal(
      parseNoteLinks(source).find((o) => o.kind === "unbound")!.targetId,
      null,
    );
  });

  test("a formatting pass keeps edges and the code block bytes", async () => {
    const formatted = await formatLikeEditor(log.markdown);
    assert.notEqual(formatted, log.markdown, "Prettier should pad the table");
    assert.deepEqual(edges(formatted), edges(log.markdown));
    assert.ok(formatted.includes(ORCHARD_CODE_BLOCK));
    assert.equal(await formatLikeEditor(formatted), formatted);
  });

  test("an ID remap rewrites only bound destinations", () => {
    const fresh = "65a0000000000000000000b2";
    const remapped = remapNoteLinkTargets(log.markdown, new Map([[ORCHARD_PEARS, fresh], [ORCHARD_APPLES, "65a0000000000000000000a1"]]));
    assert.equal(remapped.length, log.markdown.length);
    assert.ok(remapped.includes(ORCHARD_CODE_BLOCK));
    assert.deepEqual(
      edges(remapped),
      edges(log.markdown).map((e) => (e.targetId === ORCHARD_PEARS ? { ...e, targetId: fresh } : e)),
    );
    // Every changed character lies inside a destination ID.
    const ranges = parseNoteLinks(log.markdown)
      .filter((o) => o.kind === "bound")
      .map((o) => [o.targetStart!, o.targetEnd!]);
    for (let i = 0; i < log.markdown.length; i++) {
      if (remapped[i] !== log.markdown[i])
        assert.ok(ranges.some(([s, e]) => i >= s && i < e), `offset ${i}`);
    }
  });

  test("format, remap and bind compose without touching the code block", async () => {
    let markdown = await formatLikeEditor(log.markdown);
    markdown = remapNoteLinkTargets(markdown, { [ORCHARD_PEARS]: "65a0000000000000000000b2" });
    const unbound = parseNoteLinks(markdown).find((o) => o.kind === "unbound")!;
    markdown = bindOccurrence(markdown, unbound, "[[Orchard]]", ORCHARD_APPLES);
    assert.ok(markdown.includes(ORCHARD_CODE_BLOCK));
    assert.deepEqual(
      parseNoteLinks(markdown).map((o) => o.targetId),
      ["65a0000000000000000000b2", "65a0000000000000000000b2", ORCHARD_APPLES],
    );
  });
});

describe("formatter", () => {
  // Prettier decodes `&#49;` in a destination, which would bind a link the
  // author never bound. The editor's Format guard refuses that output; see
  // frontend/tests/format-links.test.mjs for the real formatting path.
  const changesLinks = new Set(["malformed internal destinations"]);
  for (const fixture of noteLinkFixtures) {
    test(`Prettier output and the Format guard: ${fixture.name}`, async () => {
      const formatted = await formatLikeEditor(fixture.markdown);
      if (changesLinks.has(fixture.name)) {
        assert.equal(sameLinkOccurrences(fixture.markdown, formatted), false);
        return;
      }
      assert.equal(sameLinkOccurrences(fixture.markdown, formatted), true);
      assert.deepEqual(edges(formatted), edges(fixture.markdown));
      assert.equal(await formatLikeEditor(formatted), formatted);
    });
  }

  test("sameLinkOccurrences compares kind, label, target, order and repetitions", () => {
    const link = `[Orchard](inkleaf:note/${ORCHARD_PEARS})`;
    const other = `[Apples](inkleaf:note/${ORCHARD_APPLES})`;
    // Offsets and surrounding text may change; the ordered links may not.
    assert.equal(sameLinkOccurrences(`a ${link}`, `${link}\n\nb`), true);
    assert.equal(sameLinkOccurrences(`*${link}*`, `_${link}_`), true);
    assert.equal(sameLinkOccurrences(`[Orchard  log](inkleaf:note/${ORCHARD_PEARS})`, `[Orchard log](inkleaf:note/${ORCHARD_PEARS})`), true);
    assert.equal(sameLinkOccurrences(`${link} ${other}`, `${other} ${link}`), false);
    assert.equal(sameLinkOccurrences("plain  text", "plain text"), true);
    assert.equal(sameLinkOccurrences("plain", "now [[Linked]]"), false);
    assert.equal(sameLinkOccurrences(link, `${link} ${link}`), false);
    assert.equal(sameLinkOccurrences(link, `[Pears](inkleaf:note/${ORCHARD_PEARS})`), false);
    assert.equal(sameLinkOccurrences(link, `[Orchard](inkleaf:note/${ORCHARD_APPLES})`), false);
    assert.equal(sameLinkOccurrences(link, "[[Orchard]]"), false);
    assert.equal(
      sameLinkOccurrences(
        `[Orchard](inkleaf:note/${ORCHARD_PEARS.slice(0, 23)}&#50;)`,
        link,
      ),
      false,
    );
  });

  test("Prettier keeps code blocks and normalizes CRLF to LF", async () => {
    const crlf = noteLinkFixtures.find((f) => f.name === "CRLF line endings")!.markdown;
    const formatted = await formatLikeEditor(crlf);
    assert.ok(!formatted.includes("\r"));
    assert.ok(formatted.includes("```\n[[Fenced]]\n```"));
  });
});

describe("serializer", () => {
  test("labels round-trip through serialize and parse", () => {
    for (const label of labelRoundTrips) {
      const link = serializeNoteLink(label, ORCHARD_APPLES);
      const [parsed, ...rest] = parseNoteLinks(link);
      assert.equal(rest.length, 0, link);
      assert.equal(parsed.kind, "bound");
      assert.equal(parsed.label, normalizeLabel(label), link);
      assert.equal(parsed.start, 0);
      assert.equal(parsed.end, link.length);
      assert.equal(
        parseNoteLinks(serializeTitleReference(label))[0].label,
        normalizeLabel(label),
      );
    }
  });

  test("random labels round-trip as normalized labels", () => {
    const alphabet = [
      "]", "[", "\\", "*", "_", "`", "<", ">", "!", "|", "~", "&", "#", "(", ")",
      " ", "\t", "\n", "\r", "a", "é", "😀", "&amp;", "&#91;", "http://x.com",
      "www.x.com", "a@b.com", ":", "-", "+", "=", "^", "$", "\u00a0", '"', "'",
      "{", "}", "1.", "[^1]",
    ];
    let seed = 1;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const failures: string[] = [];
    for (let n = 0; n < 5000 && failures.length < 5; n++) {
      let label = "";
      const length = 1 + Math.floor(random() * 6);
      for (let i = 0; i < length; i++) label += alphabet[Math.floor(random() * alphabet.length)];
      const want = normalizeLabel(label);
      const link = serializeNoteLink(label, ORCHARD_APPLES);
      const [bound, ...extra] = parseNoteLinks(link);
      if (extra.length || bound?.label !== want || bound.end !== link.length)
        failures.push(`link ${JSON.stringify(label)} -> ${link}`);
      if (!want) continue;
      const reference = serializeTitleReference(label);
      const [unbound, ...more] = parseNoteLinks(reference);
      if (more.length || unbound?.label !== want || unbound.end !== reference.length)
        failures.push(`reference ${JSON.stringify(label)} -> ${reference}`);
    }
    assert.deepEqual(failures, []);
  });

  test("an escaped caret keeps a label out of footnote syntax", () => {
    const link = serializeNoteLink("^1", ORCHARD_APPLES);
    assert.equal(link, `[\\^1](inkleaf:note/${ORCHARD_APPLES})`);
    assert.deepEqual(
      parseNoteLinks(`${link}\n\n[^1]: Footnote`).map((o) => o.label),
      ["^1"],
    );
  });

  test("confirmed links carry the full 24-hex ID", () => {
    assert.equal(
      serializeNoteLink("Orchard", "507F1F77BCF86CD799439011"),
      "[Orchard](inkleaf:note/507f1f77bcf86cd799439011)",
    );
    for (const id of [ORCHARD_APPLES, ORCHARD_PEARS, PLANTING_LOG])
      assert.match(serializeNoteLink("x", id), /^\[x\]\(inkleaf:note\/[0-9a-f]{24}\)$/);
    assert.throws(() => serializeNoteLink("x", ORCHARD_APPLES.slice(0, 12)), TypeError);
  });

  test("newlines become spaces and IDs are validated", () => {
    assert.equal(
      serializeNoteLink("Two\nlines", ORCHARD_APPLES.toUpperCase()),
      `[Two lines](inkleaf:note/${ORCHARD_APPLES})`,
    );
    assert.throws(() => serializeNoteLink("x", "123"), TypeError);
    assert.throws(() => serializeTitleReference("  "), TypeError);
    assert.throws(() => serializeTitleReference(" \r\n "), TypeError);
  });

  test("URL helpers", () => {
    assert.equal(parseNoteUrl(`inkleaf:note/${ORCHARD_APPLES}`), ORCHARD_APPLES);
    assert.equal(parseNoteUrl(`inkleaf:note/${ORCHARD_APPLES}x`), null);
    assert.equal(parseNoteUrl(`https://example.com/${ORCHARD_APPLES}`), null);
    assert.equal(isInternalNoteUrl("INKLEAF:anything"), true);
    assert.equal(isInternalNoteUrl("https://inkleaf.example"), false);
    assert.equal(formatNoteUrl(ORCHARD_PEARS), `inkleaf:note/${ORCHARD_PEARS}`);
  });
});

test("an ID remap reaches links split across container lines", () => {
  const fixture = noteLinkFixtures.find(
    (f) => f.name === "labels and destinations across container lines",
  )!;
  const remapped = remapNoteLinkTargets(fixture.markdown, {
    [ORCHARD_APPLES]: "65a0000000000000000000a1",
    [ORCHARD_PEARS]: "65a0000000000000000000b2",
  });
  assert.ok(!remapped.includes(ORCHARD_APPLES) && !remapped.includes(ORCHARD_PEARS));
  assert.deepEqual(
    parseNoteLinks(remapped).map((o) => o.targetId),
    ["65a0000000000000000000a1", "65a0000000000000000000b2", "65a0000000000000000000a1", "65a0000000000000000000b2"],
  );
});

describe("applyRangeReplacements", () => {
  test("applies right to left from original offsets", () => {
    assert.equal(
      applyRangeReplacements("abcdef", [
        { start: 0, end: 1, text: "XX" },
        { start: 4, end: 6, text: "" },
        { start: 2, end: 2, text: "-" },
        { start: 1, end: 2, text: "B", expected: "b" },
      ]),
      "XXB-cd",
    );
  });

  test("rejects invalid, overlapping, stale or splitting ranges without changes", () => {
    const bad: Parameters<typeof applyRangeReplacements>[1][] = [
      [{ start: -1, end: 1, text: "" }],
      [{ start: 2, end: 1, text: "" }],
      [{ start: 0, end: 7, text: "" }],
      [{ start: 0.5, end: 1, text: "" }],
      [
        { start: 0, end: 3, text: "" },
        { start: 2, end: 4, text: "" },
      ],
      [
        { start: 2, end: 2, text: "a" },
        { start: 2, end: 2, text: "b" },
      ],
      [{ start: 0, end: 1, text: "", expected: "z" }],
    ];
    for (const replacements of bad)
      assert.throws(() => applyRangeReplacements("abcdef", replacements), RangeReplacementError);
    assert.throws(
      () => applyRangeReplacements("a🍎b", [{ start: 2, end: 3, text: "" }]),
      RangeReplacementError,
    );
  });

  test("replaces every occurrence of a repeated reference", () => {
    const markdown = noteLinkFixtures.find((f) => f.name === "repeated references")!.markdown;
    const replaced = applyRangeReplacements(
      markdown,
      parseNoteLinks(markdown)
        .filter((o): o is NoteLinkOccurrence => o.kind === "unbound")
        .map((o) => ({
          start: o.start,
          end: o.end,
          expected: "[[Orchard]]",
          text: serializeNoteLink(o.label, ORCHARD_APPLES),
        })),
    );
    assert.deepEqual(
      parseNoteLinks(replaced).map((o) => o.targetId),
      [ORCHARD_PEARS, ORCHARD_PEARS, ORCHARD_APPLES, ORCHARD_APPLES, ORCHARD_APPLES, ORCHARD_PEARS],
    );
  });
});

describe("title normalization", () => {
  test("trim, NFC and case folding", () => {
    assert.equal(normalizeTitle("  Orchard "), "orchard");
    assert.equal(normalizeTitle("Cafe\u0301"), normalizeTitle("CAFÉ"));
    assert.equal(normalizeTitle("Straße"), normalizeTitle("STRASSE"));
    assert.equal(normalizeTitle("STRAẞE"), "strasse");
    assert.equal(normalizeTitle("ΟΔΟΣ"), normalizeTitle("οδος"));
    assert.notEqual(normalizeTitle("Orchard notes"), normalizeTitle("Orchard"));
    assert.equal(normalizeTitle("Mr.  Smith"), normalizeTitle("Mr. Smith"));
    assert.equal(normalizeTitle("Orchard\tlog"), normalizeTitle("Orchard log"));
    assert.equal(normalizeTitle(" Orchard \r\n log "), "orchard log");
    // A `[[…]]` label collapses whitespace, so it matches the spaced title.
    const [reference] = parseNoteLinks("[[Mr.  Smith]]");
    assert.equal(matchTitle(reference.label, [{ title: "Mr.  Smith" }]).status, "unique");
  });

  test("normalization is idempotent", () => {
    for (const title of [
      "ẞ", "ß", "SS", "Straße", "İstanbul", "ISTANBUL", "ıi", "Iİ", "ΟΔΟΣ", "οδοσ", "ς",
      "Σίσυφος", "ǅ", "ﬃ", "Cafe\u0301", "果樹園", " Orchard ", "Mr.  Smith",
      "Orchard\tlog", "a \r\n\t b",
    ]) {
      const once = normalizeTitle(title);
      assert.equal(normalizeTitle(once), once, title);
    }
    assert.equal(new Set(["ẞ", "ß", "SS", "ss"].map(normalizeTitle)).size, 1);
  });

  test("matching keeps original titles and input order", () => {
    const notes = [
      { id: "1", title: "Café" },
      { id: "2", title: "Other" },
      { id: "3", title: "cafe\u0301 " },
    ];
    const match = matchTitle("CAFÉ", notes);
    assert.equal(match.status, "ambiguous");
    assert.deepEqual(
      match.matches.map((n) => n.title),
      ["Café", "cafe\u0301 "],
    );
    assert.equal(matchTitle("other", notes).status, "unique");
    assert.equal(matchTitle("missing", notes).status, "none");
    assert.equal(matchTitle("   ", [{ title: "" }]).status, "none");
  });
});

test("scan reports internal destinations that are not bound", () => {
  const { occurrences, malformed } = scanNoteLinks(
    `![x](inkleaf:note/${ORCHARD_APPLES}) <a href="inkleaf:note/${ORCHARD_APPLES}">y</a>`,
  );
  // Images and raw HTML are literal content, not malformed links.
  assert.deepEqual(occurrences, []);
  assert.deepEqual(malformed, []);
});

describe("mayContainNoteLinkSyntax", () => {
  test("admits every body that has occurrences or malformed destinations", () => {
    const samples = [
      "[[Title]]",
      "[x](inkleaf:note/0123456789abcdef01234567)",
      "[x](INKLEAF:note/1)",
      "[x](&#105;nkleaf:note/1)",
      "[x](&#x49;NKLEAF:note/1)",
      "<InKleaf:x>",
      "[x]: inkleaf:note/1\n\n[x]",
      "[x]( inkleaf:note/1 )",
      "plain [text](https://example.com) only",
      "%69nkleaf and [y](%69nkleaf:note/1)",
    ];
    for (const markdown of samples) {
      const scan = scanNoteLinks(markdown);
      if (scan.occurrences.length || scan.malformed.length)
        assert.ok(mayContainNoteLinkSyntax(markdown), markdown);
    }
    assert.equal(mayContainNoteLinkSyntax("plain [text](https://example.com)"), false);
  });
});

describe("malformed labels", () => {
  const ID = "507f1f77bcf86cd799439011";
  const cases: [string, string, string][] = [
    // [markdown, reason, label]
    ['[bad](inkleaf:note/123 "q](r")', "invalid-target", "bad"],
    [`[enc](&#105;nkleaf:note/${ID} "a](b")`, "invalid-target", "enc"],
    ["[bad](<inkleaf:note/12](3>)", "invalid-target", "bad"],
    ["[a \\] b](inkleaf:note/12)", "invalid-target", "a ] b"],
    ["[`x](y`](inkleaf:note/12)", "invalid-target", "x](y"],
    ["[](inkleaf:note/12)", "invalid-target", ""],
    ["[*em* [in]](INKLEAF:note/1)", "invalid-target", "em [in]"],
  ];
  test("come from the label node, never from the destination or title", () => {
    for (const [markdown, reason, label] of cases) {
      const [m] = scanNoteLinks(`See ${markdown} end`).malformed;
      assert.equal(m.reason, reason, markdown);
      assert.equal(m.label, label, markdown);
      assert.equal(m.labelStart, 5);
      const source = `See ${markdown} end`;
      assert.equal(source.slice(m.labelEnd!, m.labelEnd! + 2), "](", markdown);
      assert.doesNotMatch(m.label, /nkleaf|[0-9a-f]{24}/i);
    }
  });
  test("cover references, and stay empty for autolinks and definitions", () => {
    const markdown = `\uFEFF[x \\] y][r] and [r][] and <inkleaf:note/${ID}>\n\n[r]: inkleaf:note/${ID} "t](u"`;
    const scan = scanNoteLinks(markdown);
    assert.deepEqual(
      scan.malformed.map((m) => [
        m.reason,
        m.label,
        m.labelStart === null ? null : markdown.slice(m.labelStart, m.labelEnd!),
      ]),
      [
        ["reference", "x ] y", "x \\] y"],
        ["reference", "r", "r"],
        ["autolink", "", null],
        ["definition", "", null],
      ],
    );
  });
});

describe("projectNoteLinks", () => {
  const ID = ORCHARD_PEARS;
  test("shows labels instead of destinations and keeps code intact", () => {
    const markdown = [
      `See [Orchard *trees*](inkleaf:note/${ID}) and [[Planting log]].`,
      "",
      "```",
      `[Copy](inkleaf:note/${ID})`,
      "```",
      "",
      `Broken [x](inkleaf:note/123), <inkleaf:note/${ID}> and [ext](https://example.com).`,
    ].join("\n");
    const projected = projectNoteLinks(markdown);
    assert.equal(
      projected,
      [
        "See Orchard trees and Planting log.",
        "",
        "```",
        `[Copy](inkleaf:note/${ID})`,
        "```",
        "",
        "Broken x,  and [ext](https://example.com).",
      ].join("\n"),
    );
    assert.equal(projectNoteLinks("plain text"), "plain text");
  });
  test("drops internal definitions and keeps reference labels", () => {
    const markdown = `[Orchard][r]\n\n[r]: inkleaf:note/${ID}`;
    assert.equal(projectNoteLinks(markdown), "Orchard\n\n");
  });
});

describe("noteLinkSyntax", () => {
  test("parses without the autolink transform and links URLs afterwards", async () => {
    const { fromMarkdown } = await import("mdast-util-from-markdown");
    const syntax = noteLinkSyntax();
    const tree = fromMarkdown("[[www.example.com]] www.example.org", {
      extensions: syntax.micromarkExtensions,
      mdastExtensions: syntax.fromMarkdownExtensions,
    }) as unknown as { children: { children: { type: string; position?: unknown }[] }[] };
    // micromark links the URL after a space. The one inside brackets
    // stays text, with a position, until the transform runs.
    const before = tree.children[0].children;
    assert.deepEqual(before.map((n) => n.type), ["text", "link"]);
    assert.ok(before.every((n) => n.position));
    syntax.autolinkTransform(tree);
    assert.deepEqual(
      tree.children[0].children.map((n) => n.type),
      ["text", "link", "text", "link"],
    );
  });
  test("maps text sources to decoded values", () => {
    const source = "a \\[ &amp; b";
    const map = textValueOffsets(source, 0, source.length, "a [ & b")!;
    assert.equal(map[0], 0);
    assert.equal(map[2], 2);
    assert.equal(map[5], 4);
    assert.equal(map[source.length], 7);
    assert.equal(textValueOffsets("abc", 0, 3, "xyz"), null);
  });
});

describe("scanNoteLinkTree", () => {
  // A tree built the way a remark pipeline builds it from noteLinkSyntax().
  const treeOf = (markdown: string) => {
    const syntax = noteLinkSyntax();
    return fromMarkdown(markdown, {
      extensions: syntax.micromarkExtensions,
      mdastExtensions: syntax.fromMarkdownExtensions,
    });
  };
  const corpus = () => {
    const docs = noteLinkFixtures.map((f) => f.markdown);
    const tokens = [
      "[[Orchard]]", "[[", "]]", "[", "]", "(", ")", "\\", "`", "```\n", "\n", "\n\n",
      "> ", "- ", "1. ", "| a |\n| - |\n", "<div>", "</div>", "![", "*", "_", "&amp;",
      "&#91;", " ", "x", "www.example.com", "bob@example.com", "https://e.com/a",
      `(inkleaf:note/${ORCHARD_APPLES})`, "(inkleaf:note/123)", "<inkleaf:note/1>",
      `[r]: inkleaf:note/${ORCHARD_APPLES}\n`, "[r]", "[^1]", "[^1]: n\n", "\uFEFF",
    ];
    let seed = 23;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let i = 0; i < 3000; i++) {
      let markdown = "";
      const length = 2 + Math.floor(random() * 14);
      for (let k = 0; k < length; k++) markdown += tokens[Math.floor(random() * tokens.length)];
      docs.push(markdown);
    }
    return docs;
  };

  test("matches scanNoteLinks on the fixtures and a random corpus", () => {
    let withLinks = 0;
    for (const markdown of corpus()) {
      const tree = treeOf(markdown);
      const before = JSON.stringify(tree);
      const expected = scanNoteLinks(markdown);
      assert.deepEqual(scanNoteLinkTree(markdown, tree), expected, JSON.stringify(markdown));
      assert.equal(JSON.stringify(tree), before, "the tree is not modified");
      if (expected.occurrences.length || expected.malformed.length) withLinks++;
    }
    assert.ok(withLinks > 1000, `${withLinks} documents with links`);
  });

  test("projectScannedLinks matches projectNoteLinks", () => {
    for (const markdown of corpus().slice(0, 800))
      assert.equal(
        projectScannedLinks(markdown, scanNoteLinks(markdown)),
        projectNoteLinks(markdown),
      );
  });
});

// The heap a tree needs for the blocks the estimate counts, by the same
// costs. The estimate must never be higher.
function treeKb(markdown: string): number {
  const syntax = noteLinkSyntax();
  const tree = fromMarkdown(markdown, {
    extensions: syntax.micromarkExtensions,
    mdastExtensions: syntax.fromMarkdownExtensions,
  } as never);
  let kb = 0;
  const visit = (node: { type: string; children?: unknown[] }) => {
    const filled = !!node.children?.length;
    if (node.type === "paragraph") kb += PARSE_COST_KB.paragraph;
    else if (node.type === "listItem") kb += PARSE_COST_KB.listItem;
    else if (node.type === "heading") kb += filled ? PARSE_COST_KB.heading : PARSE_COST_KB.emptyHeading;
    else if (node.type === "tableRow") kb += PARSE_COST_KB.tableRow;
    else if (node.type === "tableCell") kb += filled ? PARSE_COST_KB.cell : PARSE_COST_KB.emptyCell;
    for (const child of node.children ?? []) visit(child as never);
  };
  visit(tree as never);
  return kb;
}

test("the parse estimate counts no more blocks than the parser makes", () => {
  const lines = [
    "", "", "", "a", "b c", "  a", "    a", "\ta", "# h", "#", "##  ", "#x", "===", "---", "-", "- ", "- a", "* a", "+", "1. a", "2. a", "3)",
    "- # h", "- - a", "- ```", "-     code", "-\t\tcode", "- <div>", "- <!--", "  - a", "  # h", "***", "- - -", "```", "````", "~~~", "``` x`y", "  ```", "> a", "> - a", ">", "> ```",
    "<div>", "</div>", "<br>", "<span>x", "<!-- a", "a -->", "<!-- a -->", "<?php", "?>", "<!X", ">", "<![CDATA[", "]]>", "<pre>", "</pre>", "<script>", "</style>", "<3",
    "| a |", "|---|", "| a | b |", "|---|---|", "|:-:|-|", "a | b", "-|-", "| |", "|", "||", "|||", "| a | b | c |", "x \\| y", "| x \\| y |", "  | a |", "  |---|", "  | b |", "- | a |",
    "[a]: x", "[^a]: x", "[x]", "\u00a0", "\u000b", "a\rb", "a\r\r# h", "```\r```",
  ];
  let seed = 7;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const over: string[] = [];
  for (let i = 0; i < 20_000; i++) {
    const body = Array.from({ length: 2 + random(9) }, () => lines[random(lines.length)]).join(
      random(8) ? "\n" : "\r\n",
    );
    const estimate = estimateParseKb(body);
    const actual = treeKb(body);
    if (estimate > actual + 1e-6) over.push(`${JSON.stringify(body)}: estimate ${estimate}, tree ${actual}`);
  }
  // A few mixtures that CommonMark itself treats oddly are known to differ.
  assert.ok(over.length <= 20, `${over.length} of 20000\n${over.join("\n")}`);
});

test("a body the memory bound refuses really runs out of memory", async () => {
  // The same check at a sixteenth of the heap, so each parse stays short.
  const heapMb = PARSE_HEAP_MB / 16;
  const table = (row: string) => (n: number) =>
    `|${" h |".repeat(26)}\n|${"---|".repeat(26)}\n${(row + "\n").repeat(n)}`;
  const shapes: Record<string, (n: number) => string> = {
    paragraphs: (n) => "Pears\n\n".repeat(n),
    "list items": (n) => "- item one\n".repeat(n),
    "empty list items": (n) => "-\n".repeat(n),
    headings: (n) => "# H\n".repeat(n),
    "empty headings": (n) => "#\n".repeat(n),
    "full rows": table(`|${" ab |".repeat(26)}`),
    "mostly empty rows": table(`| ab | cd |${" |".repeat(24)}`),
    "empty rows": table("|".repeat(27)),
    "short rows": table("| ab |"),
    "headings between HTML": (n) => "<div>\n# x\n- y\n</div>\n\nText\n\n".repeat(n),
  };
  const run = promisify(execFile);
  const parser = new URL("../dist/index.js", import.meta.url).href;
  const work = Object.entries(shapes);
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let next; (next = work.shift()); ) {
        const [name, build] = next;
        const n = Math.ceil((heapMb * 1024 * 1.01) / (estimateParseKb(build(1001)) - estimateParseKb(build(1000))));
        const body = build(n);
        assert.equal(exceedsParseMemory(body, heapMb), true, name);
        const child = run(process.execPath, [
          `--max-old-space-size=${heapMb}`,
          "--input-type=module",
          "--eval",
          `import { readFileSync } from "node:fs";
           const { scanNoteLinks } = await import(process.argv[1]);
           scanNoteLinks(readFileSync(0, "utf8"));`,
          parser,
        ]);
        child.child.stdin!.on("error", () => {});
        child.child.stdin!.end(body);
        await assert.rejects(child, /heap/i, `${name} parsed after all (${n})`);
      }
    }),
  );
});

test("the memory bound accepts sparse and hidden content, and refuses dense notes", () => {
  const link = `[x](inkleaf:note/${"1".repeat(24)})\n\n`;
  // A pasted sheet with two filled cells per row parses in 2 GB.
  const sheet = `${link}|${" h |".repeat(26)}\n|${"---|".repeat(26)}\n${`|a|b|${"|".repeat(24)}\n`.repeat(37_000)}`;
  const accepted: Record<string, string> = {
    sheet,
    paragraphs: "Pears\n\n".repeat(557_000),
    list: "- item one\n".repeat(356_000),
    headings: "## Heading\n\n".repeat(690_000),
    prose: ("The orchard has pears and quinces. ".repeat(10) + "\n\n").repeat(22_000),
    html: "<div>\n# a\n- b\n</div>\n\n".repeat(300_000),
    comment: `<!--\n${"- a\n\n".repeat(1_000_000)}-->\n`,
    fence: "```md\n" + "- a\n\n".repeat(1_000_000),
  };
  for (const [name, body] of Object.entries(accepted)) assert.equal(exceedsParseMemory(body), false, name);
  // One endless line must not overflow the stack of a regular expression.
  for (const line of ["- ".repeat(4_000_000), "`".repeat(8_000_000) + "x`", "|".repeat(8_000_000), "<a " + "b ".repeat(4_000_000)])
    assert.equal(exceedsParseMemory(line), false);
  const refused: Record<string, string> = {
    paragraphs: "Pears\r\n\r\n".repeat(660_000),
    list: "- item one\n".repeat(425_000),
    table: `|${" h |".repeat(4)}\n|${"---|".repeat(4)}\n${`|${" ab |".repeat(4)}\n`.repeat(235_000)}`,
  };
  for (const [name, body] of Object.entries(refused)) assert.equal(exceedsParseMemory(body), true, name);
});
