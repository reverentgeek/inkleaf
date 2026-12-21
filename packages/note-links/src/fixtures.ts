/**
 * Shared fixtures for the note-link parser. Node and the browser both run
 * `evaluateFixtures()` and must produce identical JSON.
 */
import {
  NOTE_LINK_PARSER_VERSION,
  applyRangeReplacements,
  escapeLinkLabel,
  matchTitle,
  normalizeTitle,
  parseNoteLinks,
  remapNoteLinkTargets,
  scanNoteLinks,
  serializeNoteLink,
  serializeTitleReference,
  type MalformedNoteLinkReason,
  type NoteLinkKind,
  type NoteLinkScan,
} from "./index.js";

export const ORCHARD_APPLES = "507f1f77bcf86cd799439011";
export const ORCHARD_PEARS = "507f1f77bcf86cd799439012";
export const PLANTING_LOG = "507f1f77bcf86cd799439013";

/** The code block in the planting log, which must survive every rewrite. */
export const ORCHARD_CODE_BLOCK = [
  "```markdown",
  `Copy this: [Orchard](inkleaf:note/${ORCHARD_APPLES}) or [[Orchard]]`,
  "```",
].join("\n");

export interface FixtureNote {
  id: string;
  title: string;
  markdown: string;
}

/**
 * Two notes titled Orchard, and a third linking to the second by ID with a
 * code block that contains the same syntax pointing at the first.
 */
export const orchardLibrary: FixtureNote[] = [
  {
    id: ORCHARD_APPLES,
    title: "Orchard",
    markdown: "# Orchard\n\nApple rows along the north fence.",
  },
  {
    id: ORCHARD_PEARS,
    title: "Orchard",
    markdown: "# Orchard\n\nPear rows planted in spring.",
  },
  {
    id: PLANTING_LOG,
    title: "Planting log",
    markdown: [
      "# Planting log",
      "",
      `Check the [pear orchard](inkleaf:note/${ORCHARD_PEARS}) before pruning.`,
      "",
      ORCHARD_CODE_BLOCK,
      "",
      "| Row | Notes |",
      "|---|---|",
      `| 3 | See [Orchard](inkleaf:note/${ORCHARD_PEARS}) |`,
      "",
      "Undecided: [[Orchard]]",
    ].join("\n"),
  },
];

export interface ExpectedOccurrence {
  kind: NoteLinkKind;
  /** Exact source text of the whole token. */
  text: string;
  label: string;
  targetId: string | null;
}

export interface ExpectedMalformed {
  reason: MalformedNoteLinkReason;
  text: string;
}

export interface NoteLinkFixture {
  name: string;
  markdown: string;
  expected: ExpectedOccurrence[];
  malformed?: ExpectedMalformed[];
}

const A = ORCHARD_APPLES;
const B = ORCHARD_PEARS;
const bound = (text: string, label: string, targetId: string): ExpectedOccurrence => ({
  kind: "bound",
  text,
  label,
  targetId,
});
const unbound = (text: string, label: string): ExpectedOccurrence => ({
  kind: "unbound",
  text,
  label,
  targetId: null,
});

export const noteLinkFixtures: NoteLinkFixture[] = [
  {
    name: "orchard planting log",
    markdown: orchardLibrary[2].markdown,
    expected: [
      bound(`[pear orchard](inkleaf:note/${B})`, "pear orchard", B),
      bound(`[Orchard](inkleaf:note/${B})`, "Orchard", B),
      unbound("[[Orchard]]", "Orchard"),
    ],
  },
  {
    name: "emoji before links",
    markdown: `🍎🍐 [Orchard](inkleaf:note/${B}) then 👩🏽‍🌾 [[Orchard]] 🌳`,
    expected: [
      bound(`[Orchard](inkleaf:note/${B})`, "Orchard", B),
      unbound("[[Orchard]]", "Orchard"),
    ],
  },
  {
    name: "literal brackets",
    markdown: [
      "\\[\\[Escaped both]] and \\[[Escaped first]] and [[Escaped close\\]] text",
      "&#91;&#91;Entity]] and [single] and [[ ]] and [[]] and [[Open",
      "line]] then [[Fish \\] Chips]] and \\\\[[After backslash]]",
      "[[[Triple]]] and [[a [b] c]]",
    ].join("\n"),
    expected: [
      unbound("[[Fish \\] Chips]]", "Fish ] Chips"),
      unbound("[[After backslash]]", "After backslash"),
      unbound("[[Triple]]", "Triple"),
    ],
  },
  {
    name: "literal code, HTML, images and external links",
    markdown: [
      "Inline `[[Code]]` and `[Code](inkleaf:note/" + A + ")`.",
      "",
      "    [[Indented]] [Indented](inkleaf:note/" + A + ")",
      "",
      "~~~",
      "[[Fenced]] [Fenced](inkleaf:note/" + A + ")",
      "~~~",
      "",
      `<a href="inkleaf:note/${A}">[[Html]]</a>`,
      "",
      `<div>`,
      `[[Html block]]`,
      `</div>`,
      "",
      `![Orchard](inkleaf:note/${A}) [External [[Inside]]](https://example.com/[[x]])`,
      "https://example.com/[[Autolinked]] and www.example.com",
      "",
      `[After](inkleaf:note/${A})`,
    ].join("\n"),
    // Only the tags of inline HTML are raw. CommonMark parses the text
    // between them as Markdown, exactly as the preview does.
    expected: [
      unbound("[[Html]]", "Html"),
      bound(`[After](inkleaf:note/${A})`, "After", A),
    ],
  },
  {
    name: "malformed internal destinations",
    markdown: [
      "[Short](inkleaf:note/507f1f77) and [Bad hex](inkleaf:note/507f1f77bcf86cd79943901z)",
      `[Long](inkleaf:note/${A}0) and [Other](inkleaf:notes/${A}) and <inkleaf:note/${A}>`,
      `[Encoded](inkleaf:note/${A.slice(0, 23)}&#49;) and [Spaced](<inkleaf:note/${A} x>)`,
      "",
      "[Ref][orchard]",
      "",
      `[orchard]: inkleaf:note/${A}`,
      "",
      `[Valid](inkleaf:note/${A})`,
    ].join("\n"),
    expected: [bound(`[Valid](inkleaf:note/${A})`, "Valid", A)],
    malformed: [
      { reason: "invalid-target", text: "[Short](inkleaf:note/507f1f77)" },
      {
        reason: "invalid-target",
        text: "[Bad hex](inkleaf:note/507f1f77bcf86cd79943901z)",
      },
      { reason: "invalid-target", text: `[Long](inkleaf:note/${A}0)` },
      { reason: "invalid-target", text: `[Other](inkleaf:notes/${A})` },
      { reason: "autolink", text: `<inkleaf:note/${A}>` },
      {
        reason: "invalid-target",
        text: `[Encoded](inkleaf:note/${A.slice(0, 23)}&#49;)`,
      },
      { reason: "invalid-target", text: `[Spaced](<inkleaf:note/${A} x>)` },
      { reason: "reference", text: "[Ref][orchard]" },
      { reason: "definition", text: `[orchard]: inkleaf:note/${A}` },
    ],
  },
  {
    name: "GFM table",
    markdown: [
      "| Note | Link |",
      "| :--- | ---: |",
      `| [[Pipe \\| title]] | [Orchard](inkleaf:note/${B}) |`,
      `| \`[[Code]]\` | [**Bold** _label_](<inkleaf:note/${A}> "Apples") |`,
    ].join("\n"),
    expected: [
      unbound("[[Pipe \\| title]]", "Pipe | title"),
      bound(`[Orchard](inkleaf:note/${B})`, "Orchard", B),
      bound(`[**Bold** _label_](<inkleaf:note/${A}> "Apples")`, "Bold label", A),
    ],
  },
  {
    name: "CRLF line endings",
    markdown: [
      "Line one",
      `[Orchard](inkleaf:note/${B})`,
      "",
      "```",
      "[[Fenced]]",
      "```",
      "[[Pear]] and [Split",
      `label](inkleaf:note/${A})`,
      "",
    ].join("\r\n"),
    expected: [
      bound(`[Orchard](inkleaf:note/${B})`, "Orchard", B),
      unbound("[[Pear]]", "Pear"),
      bound(`[Split\r\nlabel](inkleaf:note/${A})`, "Split label", A),
    ],
  },
  {
    name: "repeated references",
    markdown: `[Orchard](inkleaf:note/${B}) [Orchard](inkleaf:note/${B}) [[Orchard]] [[Orchard]] [Apples](inkleaf:note/${A}) [Orchard](inkleaf:note/${B})`,
    expected: [
      bound(`[Orchard](inkleaf:note/${B})`, "Orchard", B),
      bound(`[Orchard](inkleaf:note/${B})`, "Orchard", B),
      unbound("[[Orchard]]", "Orchard"),
      unbound("[[Orchard]]", "Orchard"),
      bound(`[Apples](inkleaf:note/${A})`, "Apples", A),
      bound(`[Orchard](inkleaf:note/${B})`, "Orchard", B),
    ],
  },
  {
    name: "mixed scripts",
    markdown: `[果樹園](inkleaf:note/${A}) [[Обстлер]] [[بستان]] [[Ὀπώρα]] [[Cafe\u0301]] [Ünïcödé](inkleaf:note/${B.toUpperCase()})`,
    expected: [
      bound(`[果樹園](inkleaf:note/${A})`, "果樹園", A),
      unbound("[[Обстлер]]", "Обстлер"),
      unbound("[[بستان]]", "بستان"),
      unbound("[[Ὀπώρα]]", "Ὀπώρα"),
      unbound("[[Cafe\u0301]]", "Cafe\u0301"),
      bound(`[Ünïcödé](inkleaf:note/${B.toUpperCase()})`, "Ünïcödé", B),
    ],
  },
  {
    name: "self link",
    markdown: `# Planting log\n\nBack to [this note](inkleaf:note/${PLANTING_LOG}) and [[Planting log]].`,
    expected: [
      bound(`[this note](inkleaf:note/${PLANTING_LOG})`, "this note", PLANTING_LOG),
      unbound("[[Planting log]]", "Planting log"),
    ],
  },
  {
    name: "byte order mark and nested structure",
    markdown: `\uFEFF> Quote [[Quoted]]\n>\n> - [x] task [Task](inkleaf:note/${A})\n\n1. *[[Emphasis]]* ~~[[Struck]]~~\n\nFootnote[^1].\n\n[^1]: Note [[Footnote]]\n\n## [[Heading]]`,
    expected: [
      unbound("[[Quoted]]", "Quoted"),
      bound(`[Task](inkleaf:note/${A})`, "Task", A),
      unbound("[[Emphasis]]", "Emphasis"),
      unbound("[[Struck]]", "Struck"),
      unbound("[[Footnote]]", "Footnote"),
      unbound("[[Heading]]", "Heading"),
    ],
  },
  {
    name: "autolink literals",
    markdown: [
      "[[Orchard]] (see www.example.com)",
      "[[Orchard]] [https://example.com",
      "[[Orchard]] and bob\\@example.com",
      '[[Orchard]] and "www.example.com"',
      "[[www.example.com]] and [[bob@example.com]] and [[https://example.com/a]] and [[Pears]]",
      'Visit https://example.com/[[Inside]] and "https://example.com/[[Quoted]]" then [[After]]',
    ].join("\n\n"),
    expected: [
      unbound("[[Orchard]]", "Orchard"),
      unbound("[[Orchard]]", "Orchard"),
      unbound("[[Orchard]]", "Orchard"),
      unbound("[[Orchard]]", "Orchard"),
      unbound("[[www.example.com]]", "www.example.com"),
      unbound("[[bob@example.com]]", "bob@example.com"),
      unbound("[[https://example.com/a]]", "https://example.com/a"),
      unbound("[[Pears]]", "Pears"),
      unbound("[[After]]", "After"),
    ],
  },
  {
    name: "brackets win over automatic links",
    // A URL or email inside `[[…]]` is a title. A URL that starts before
    // the brackets keeps its whole path. Plain URLs and emails are not links
    // to notes.
    markdown: [
      "[[www.example.com]] [[bob@example.com]]",
      "www.example.com/[[Orchard]] and https://example.com/a/[[Orchard]]/b",
      "Plain www.example.com, https://example.com/x and bob@example.com.",
    ].join("\n\n"),
    expected: [
      unbound("[[www.example.com]]", "www.example.com"),
      unbound("[[bob@example.com]]", "bob@example.com"),
    ],
  },
  {
    name: "URLs the preview links",
    // Only the GFM autolink transform links these. A reference whose `[[`
    // falls inside such a URL is part of the URL.
    markdown: [
      "www\\.example.com/[[Escaped dot]]",
      "&#119;ww.example.com/[[Entity]]",
      '"www.example.com"[[Glued]]',
      '> "www.example.com/[[Quoted]]"\n> [[Kept in quote]]',
      '"http://x_y.com/"[[Underscore host]]',
      "éwww.example.com,>[[After accent]]",
      "http://.>[[After dot]]",
      "see www.example.com, [[After comma]]",
    ].join("\n\n"),
    expected: [
      unbound("[[Kept in quote]]", "Kept in quote"),
      unbound("[[Underscore host]]", "Underscore host"),
      unbound("[[After accent]]", "After accent"),
      unbound("[[After dot]]", "After dot"),
      unbound("[[After comma]]", "After comma"),
    ],
  },
  {
    name: "label breaks, HTML and images",
    markdown: [
      `[Hard  \nbreak](inkleaf:note/${A})`,
      `[Back\\\nslash](inkleaf:note/${B})`,
      `[<b>Bold</b> tag](inkleaf:note/${A})`,
      `[![Alt](x.png) image](inkleaf:note/${B})`,
    ].join(" "),
    expected: [
      bound(`[Hard  \nbreak](inkleaf:note/${A})`, "Hard break", A),
      bound(`[Back\\\nslash](inkleaf:note/${B})`, "Back slash", B),
      bound(`[<b>Bold</b> tag](inkleaf:note/${A})`, "Bold tag", A),
      bound(`[![Alt](x.png) image](inkleaf:note/${B})`, "Alt image", B),
    ],
  },
  {
    name: "label whitespace",
    // Prettier collapses whitespace inside labels, so labels do too.
    markdown: `See [Mr.  Smith](inkleaf:note/${A}). [Orchard\tlog](inkleaf:note/${B}) and [[Two  spaced\ttitle]].`,
    expected: [
      bound(`[Mr.  Smith](inkleaf:note/${A})`, "Mr. Smith", A),
      bound(`[Orchard\tlog](inkleaf:note/${B})`, "Orchard log", B),
      unbound("[[Two  spaced\ttitle]]", "Two spaced title"),
    ],
  },
  {
    name: "embeds stay literal",
    markdown: "![[Orchard]] and \\![[Escaped bang]] and !![[Double]] and ![alt [[x]]](img.png)",
    expected: [unbound("[[Escaped bang]]", "Escaped bang")],
  },
  {
    name: "labels and destinations across container lines",
    markdown: [
      "[Trailing space ",
      ` ](inkleaf:note/${A})`,
      "",
      "> [Quoted",
      `> ](inkleaf:note/${B})`,
      "",
      "- [Listed",
      `  ](inkleaf:note/${A})`,
      "",
      "> [Next line](",
      `> <inkleaf:note/${B}>)`,
    ].join("\n"),
    expected: [
      bound(`[Trailing space \n ](inkleaf:note/${A})`, "Trailing space", A),
      bound(`[Quoted\n> ](inkleaf:note/${B})`, "Quoted", B),
      bound(`[Listed\n  ](inkleaf:note/${A})`, "Listed", A),
      bound(`[Next line](\n> <inkleaf:note/${B}>)`, "Next line", B),
    ],
  },
  {
    name: "definitions and footnotes take precedence",
    markdown: [
      "[[Orchard]] is a reference link here.",
      `[^1](inkleaf:note/${A}) is a footnote call, [\\^1](inkleaf:note/${B}) is not.`,
      "",
      "[Orchard]: https://example.com",
      "",
      "[^1]: Footnote",
    ].join("\n"),
    expected: [bound(`[\\^1](inkleaf:note/${B})`, "^1", B)],
  },
  {
    name: "two byte order marks",
    markdown: "\uFEFF\uFEFF[[Twice]]",
    expected: [unbound("[[Twice]]", "Twice")],
  },
  {
    name: "escaped labels",
    markdown: `[Fish \\[and\\] \\*Chips\\* \\& more](inkleaf:note/${A}) [](inkleaf:note/${B})`,
    expected: [
      bound(`[Fish \\[and\\] \\*Chips\\* \\& more](inkleaf:note/${A})`, "Fish [and] *Chips* & more", A),
      bound(`[](inkleaf:note/${B})`, "", B),
    ],
  },
];

/** Labels that must survive `serialize` then `parse` unchanged. */
export const labelRoundTrips = [
  "Orchard",
  "Fish [and] chips",
  "a\\b",
  "*not emphasis* _nor this_",
  "`tick` <b>tag</b> | pipe ~tilde~",
  "![not image]",
  "&amp; &#91; & plain",
  "果樹園 🍎 Обстлер",
  "  padded  ",
  "trailing backslash \\",
  "^1",
  "line \r\n break\nagain",
  "www.example.com",
  "bob@example.com",
  "https://example.com/a?b=c",
];

export const titleSamples = [
  "Orchard",
  "  orchard ",
  "ORCHARD",
  "Café",
  "Cafe\u0301",
  "Straße",
  "STRASSE",
  "ΟΔΟΣ",
  "οδος",
  "İstanbul",
  "果樹園",
];

/** Everything both runtimes must compute identically. */
export function evaluateFixtures() {
  const scans: Record<string, NoteLinkScan> = {};
  for (const fixture of noteLinkFixtures) scans[fixture.name] = scanNoteLinks(fixture.markdown);

  const roundTrips = labelRoundTrips.map((label) => {
    const link = serializeNoteLink(label, ORCHARD_APPLES);
    const reference = serializeTitleReference(label);
    return {
      label,
      escaped: escapeLinkLabel(label),
      link,
      linkParsed: parseNoteLinks(link).map((o) => o.label),
      reference,
      referenceParsed: parseNoteLinks(reference).map((o) => o.label),
    };
  });

  const log = orchardLibrary[2].markdown;
  const remapped = remapNoteLinkTargets(log, {
    [ORCHARD_APPLES]: "65a000000000000000000001",
    [ORCHARD_PEARS]: "65a000000000000000000002",
  });
  const unbound = parseNoteLinks(log).find((o) => o.kind === "unbound")!;
  const bound = applyRangeReplacements(log, [
    {
      start: unbound.start,
      end: unbound.end,
      expected: "[[Orchard]]",
      text: serializeNoteLink(unbound.label, ORCHARD_APPLES),
    },
  ]);

  return {
    parserVersion: NOTE_LINK_PARSER_VERSION,
    scans,
    roundTrips,
    titles: titleSamples.map((title) => normalizeTitle(title)),
    orchardMatches: matchTitle(" orchard ", orchardLibrary).matches.map((n) => n.id),
    remapped: { markdown: remapped, occurrences: parseNoteLinks(remapped) },
    bound: { markdown: bound, occurrences: parseNoteLinks(bound) },
  };
}

/**
 * Differences between a fixture's expectations and the parser output, as
 * readable strings. An empty array means the fixture passes.
 */
export function fixtureMismatches(fixture: NoteLinkFixture): string[] {
  const { occurrences, malformed } = scanNoteLinks(fixture.markdown);
  const problems: string[] = [];
  const actual = occurrences.map((o) => ({
    kind: o.kind,
    text: fixture.markdown.slice(o.start, o.end),
    label: o.label,
    targetId: o.targetId,
  }));
  if (JSON.stringify(actual) !== JSON.stringify(fixture.expected))
    problems.push(`occurrences ${JSON.stringify(actual)}`);
  const actualMalformed = malformed.map((m) => ({
    reason: m.reason,
    text: fixture.markdown.slice(m.start, m.end),
  }));
  if (JSON.stringify(actualMalformed) !== JSON.stringify(fixture.malformed ?? []))
    problems.push(`malformed ${JSON.stringify(actualMalformed)}`);
  occurrences.forEach((o, index) => {
    if (o.ordinal !== index) problems.push(`ordinal ${o.ordinal} at ${index}`);
    const raw = fixture.markdown.slice(o.labelStart, o.labelEnd);
    if (o.kind === "unbound" && fixture.markdown.slice(o.start, o.end) !== `[[${raw}]]`)
      problems.push(`label range ${o.labelStart}-${o.labelEnd}`);
    if (o.kind === "bound") {
      if (fixture.markdown.slice(o.start, o.labelEnd + 2) !== `[${raw}](`)
        problems.push(`label range ${o.labelStart}-${o.labelEnd}`);
      const id = fixture.markdown.slice(o.targetStart!, o.targetEnd!);
      if (id.toLowerCase() !== o.targetId) problems.push(`target range ${id}`);
    }
  });
  return problems;
}
