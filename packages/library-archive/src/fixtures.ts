/**
 * Notes whose bodies an export must preserve byte for byte. The backend,
 * Chromium and native tests share them.
 */
export interface LibraryRoundTripFixture {
  name: string;
  title: string;
  markdown: string;
  tags: string[];
}

export const libraryRoundTripFixtures: LibraryRoundTripFixture[] = [
  { name: "empty title", title: "", markdown: "No title here\n", tags: [] },
  {
    name: "leading blank lines",
    title: "Leading blanks",
    markdown: "\n\n\n  Indented first line\n",
    tags: ["format/whitespace"],
  },
  {
    name: "CRLF line endings",
    title: "Windows lines",
    markdown: "First\r\nSecond\r\n\r\nThird\r\n",
    tags: [],
  },
  {
    name: "frontmatter-like body",
    title: "Looks like YAML",
    markdown: "---\ntitle: Not metadata\ntags: [a, b]\n---\n\n# Heading\n",
    tags: ["yaml"],
  },
  {
    name: "missing final newline",
    title: "No newline",
    markdown: "Ends abruptly  ",
    tags: [],
  },
  {
    name: "non-Latin title",
    title: "果樹園 / ябълка: café?",
    markdown: "# 果樹園\n\n[Orchard](inkleaf:note/507f1f77bcf86cd799439011)\n",
    tags: ["garden/spring", "日本語"],
  },
  {
    name: "Windows device name",
    title: "con.txt",
    markdown: "\tTabbed\n",
    tags: [],
  },
  {
    name: "trailing whitespace and emoji",
    title: "  👩‍👩‍👧 family . ",
    markdown: "Trailing spaces   \n\n\n",
    tags: [],
  },
];

/**
 * The two reference notes for large-note import and save. Bodies are ASCII
 * prose in paragraphs, built deterministically to an exact UTF-8 size and an
 * exact size of the save request the editor sends,
 * `{"title","markdown","tags":[],"notebookId":"default","expectedUpdatedAt"}`:
 *
 * - "Almost full": 5,119,373 Markdown bytes. Its save request is 5,242,848
 *   bytes and fits the 5,242,880-byte JSON limit, but its one-note import
 *   batch doesn't, so an import sends it in chunks.
 * - "Short paragraphs": 4,899,984 Markdown bytes. Its many line breaks
 *   escape to two bytes each, so its save request is 5,308,438 bytes and
 *   needs the framed save path as well as chunked import.
 */
export interface LargeNoteFixture {
  name: string;
  title: string;
  markdown: string;
  /** UTF-8 bytes of the body. */
  markdownBytes: number;
  /** UTF-8 bytes of the editor's JSON save request for this note. */
  saveRequestBytes: number;
}

const WORDS =
  "orchard pruning soil moisture spring growth north fence apple pear quince cider frost bloom graft".split(
    " ",
  );

/** Paragraphs separated by blank lines, with exactly `newlines` line feeds. */
function paragraphs(totalBytes: number, newlines: number): string {
  const breaks = Math.floor(newlines / 2);
  const tail = newlines % 2 ? "\n" : "";
  const textBytes = totalBytes - newlines;
  const count = breaks + 1;
  const base = Math.floor(textBytes / count);
  let extra = textBytes - base * count;
  const parts: string[] = [];
  let w = 0;
  for (let i = 0; i < count; i++) {
    const length = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
    let text = "";
    while (text.length < length) text += (text ? " " : "") + WORDS[w++ % WORDS.length];
    parts.push(text.slice(0, length));
  }
  return parts.join("\n\n") + tail;
}

function saveEnvelopeBytes(title: string): number {
  return JSON.stringify({
    title,
    markdown: "",
    tags: [],
    notebookId: "default",
    expectedUpdatedAt: "2026-12-21T12:00:00.000Z",
  }).length;
}

function largeNote(name: string, title: string, markdownBytes: number, saveRequestBytes: number): LargeNoteFixture {
  // Plain ASCII prose escapes only its line feeds, one extra byte each.
  const newlines = saveRequestBytes - markdownBytes - saveEnvelopeBytes(title);
  return { name, title, markdown: paragraphs(markdownBytes, newlines), markdownBytes, saveRequestBytes };
}

let largeCache: LargeNoteFixture[] | null = null;
export function largeNoteFixtures(): LargeNoteFixture[] {
  largeCache ??= [
    largeNote("almost full", "Almost full", 5_119_373, 5_242_848),
    largeNote("short paragraphs", "Short paragraphs", 4_899_984, 5_308_438),
  ];
  return largeCache;
}
