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
