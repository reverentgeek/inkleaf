import { test } from "node:test";
import assert from "node:assert/strict";
import { collection } from "./helpers/collection.js";

// Search impact of note links: embedding input, keyword results and
// displayed snippets for linked and unlinked versions of the same note.

Object.assign(process.env, {
  NODE_ENV: "test",
  SQLITE_PATH: ":memory:",
  MONGODB_URI: "",
  OPENAI_API_KEY: "",
  VOYAGE_API_KEY: "",
});
const { getSqlite } = await import("../src/db/sqlite.js");
const notes = await import("../src/services/notes.service.js");
const links = await import("../src/services/links.service.js");
const { prepareTextForEmbedding } = await import("../src/services/embeddings.js");
const { pushDirtyNotes, pushPendingEmbeddings } = await import(
  "../src/services/sync.service.js"
);
const { searchWithContext } = await import("../src/services/search.service.js");
const { linkSafeHighlights } = await import("../src/services/snippet.js");

const ID = "507f1f77bcf86cd799439011";
// An authored code sample, which stays literal everywhere.
const CODE = "507f1f77bcf86cd7994390ff";
const linked = [
  `Prune the [Orchard ledger](inkleaf:note/${ID}) before spring, see [[Planting log]].`,
  "",
  "```md",
  `[Example](inkleaf:note/${CODE})`,
  "```",
].join("\n");
const unlinked = [
  "Prune the Orchard ledger before spring, see Planting log.",
  "",
  "```md",
  `[Example](inkleaf:note/${CODE})`,
  "```",
].join("\n");

test("embedding input shows labels, keeps code and matches the unlinked note", () => {
  const text = prepareTextForEmbedding("Pruning", linked, ["garden"]);
  assert.equal(text, prepareTextForEmbedding("Pruning", unlinked, ["garden"]));
  // Only the code sample keeps its literal destination.
  assert.ok(!text.includes(ID));
  assert.ok(text.includes(CODE));
  assert.ok(text.includes("```md\n[Example](inkleaf:note/"));
  // Bodies without link syntax are byte-for-byte the 1.8.0 input.
  assert.equal(
    prepareTextForEmbedding("T", "Plain *body*", ["a", "b"]),
    "T\n\nPlain *body*\n\na, b",
  );
  // A giant body is projected from a bounded prefix and still capped.
  const giant =
    `[Label](inkleaf:note/${ID})\n\n` +
    `word [w](inkleaf:note/${ID}) `.repeat(20_000);
  const projected = prepareTextForEmbedding("Big", giant, []);
  assert.equal(projected.length, 8000);
  assert.ok(projected.startsWith("Big\n\nLabel\n\nword"));
  assert.ok(!projected.includes(ID));
});

const shownText = (r: { highlights: { path: string; texts: { value: string }[] }[] }) =>
  r.highlights
    .filter((h) => h.path === "markdown")
    .flatMap((h) => h.texts.map((t) => t.value))
    .join("");

test("offline search indexes labels, so link internals never match", async () => {
  getSqlite().exec("DELETE FROM notes");
  links.setLinkParser(async (markdown) => links.parseInline(markdown));
  const a = await notes.createNote({
    title: "Linked pruning",
    markdown: linked,
    tags: [],
    notebookId: "default",
  });
  const b = await notes.createNote({
    title: "Unlinked pruning",
    markdown: unlinked,
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  for (const query of ["ledger", "planting", "spring"]) {
    const { results, fallback } = await searchWithContext(query);
    assert.equal(fallback, "offline");
    assert.deepEqual(results.map((r) => r._id).sort(), [a._id, b._id].sort(), query);
    // Both versions show the same text: the linked one shows labels.
    const [first, second] = [a._id, b._id].map((id) =>
      shownText(results.find((r) => r._id === id)!),
    );
    assert.equal(first, second, query);
    assert.match(first.toLowerCase(), new RegExp(query));
    assert.ok(!first.includes(ID));
  }
  // Link destinations are not searchable text. The authored code sample is,
  // in both notes alike.
  for (const query of ["note", "inkleaf", CODE]) {
    const { results } = await searchWithContext(query);
    assert.deepEqual(results.map((r) => r._id).sort(), [a._id, b._id].sort(), query);
  }
  for (const query of [ID]) {
    const { results } = await searchWithContext(query);
    assert.deepEqual(results.map((r) => r._id), [], query);
  }
  const only = await notes.createNote({
    title: "Only links",
    markdown: `Prune the [Orchard ledger](inkleaf:note/${ID}), <inkleaf:note/12> and [[Quince]].`,
    tags: [],
    notebookId: "default",
  });
  await links.drainLinkIndex();
  for (const query of ["note", "inkleaf", ID]) {
    const { results } = await searchWithContext(query);
    assert.ok(!results.some((r) => r._id === only._id), query);
  }
  assert.deepEqual(
    (await searchWithContext("quince")).results.map((r) => r._id),
    [only._id],
  );

  // An edit makes the projection stale in the same write, so FTS indexes
  // the new body until the indexer projects it again.
  const edited = `${linked}\n\nMore about [Quinces](inkleaf:note/${CODE.replace("ff", "aa")}).`;
  await notes.updateNote(a._id, { markdown: edited });
  const indexed = () =>
    (
      getSqlite()
        .prepare("SELECT markdown FROM notes_fts_source WHERE rowid = (SELECT rowid FROM notes WHERE id = ?)")
        .get(a._id) as { markdown: string }
    ).markdown;
  assert.equal(indexed(), edited);
  getSqlite().exec("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)");
  await links.drainLinkIndex();
  assert.ok(indexed().endsWith("More about Quinces."));
  assert.ok(!indexed().includes(ID));
  assert.deepEqual((await searchWithContext("quinces")).results.map((r) => r._id), [a._id]);
  assert.deepEqual((await searchWithContext(CODE.replace("ff", "aa"))).results, []);
  // The index agrees with its content view.
  getSqlite().exec("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)");

  // An unlinked note keeps its FTS snippet exactly.
  const plain = await notes.createNote({
    title: "Plain",
    markdown: "Nothing linked about apricots here.",
    tags: [],
    notebookId: "default",
  });
  const { results } = await searchWithContext("apricots");
  assert.deepEqual(
    results.find((r) => r._id === plain._id)?.highlights,
    [
      {
        path: "markdown",
        texts: [
          { value: "Nothing linked about ", type: "text" },
          { value: "apricots", type: "hit" },
          { value: " here.", type: "text" },
        ],
      },
    ],
  );
  links.setLinkParser(null);
});

test("search projection never changes timestamps, sync or embedding flags", async () => {
  const db = getSqlite();
  db.exec("DELETE FROM notes");
  links.setLinkParser(async (markdown) => links.parseInline(markdown));
  const note = await notes.createNote({
    title: "Flags",
    markdown: `See [L](inkleaf:note/${ID}).`,
    tags: [],
    notebookId: "default",
  });
  db.prepare("UPDATE notes SET dirty = 0, embedding_pending = 0 WHERE id = ?").run(note._id);
  const flags = () =>
    db.prepare("SELECT updated_at, dirty, embedding_pending, synced_version FROM notes WHERE id = ?").get(note._id);
  const before = flags();
  db.prepare("UPDATE link_index_state SET pending = 1, generation = generation + 1, indexed_hash = NULL").run();
  await links.drainLinkIndex();
  assert.deepEqual(flags(), before);
  assert.equal(
    (db.prepare("SELECT search_markdown FROM notes WHERE id = ?").get(note._id) as { search_markdown: string }).search_markdown,
    "See L.",
  );
  links.setLinkParser(null);
});

test("vector-only snippets are built from labels and never cut into a link", async () => {
  const { linkSafeSnippet, buildHighlight, buildExcerpt } = await import("../src/services/snippet.js");
  const body =
    `Intro words that pad the start of this note for a while. [Orchard](inkleaf:note/${ID}) is a nice orchard to prune.`;
  // The raw window would start inside the destination.
  const raw = buildHighlight(body, "nice")[0].texts.map((t) => t.value).join("");
  assert.match(raw, /[0-9a-f]{6}/);
  const safe = linkSafeSnippet(body, "nice")[0].texts.map((t) => t.value).join("");
  assert.ok(!/inkleaf|[0-9a-f]{6}/.test(safe), safe);
  assert.match(safe, /Orchard is a nice orchard/);
  // An excerpt never ends inside link syntax either.
  const excerptBody = `${"x".repeat(75)} [Orchard](inkleaf:note/${ID}) tail`;
  assert.match(buildExcerpt(excerptBody)[0].texts[0].value, /inkl/);
  const excerpt = linkSafeSnippet(excerptBody, "zzz")[0].texts[0].value;
  assert.ok(!excerpt.includes("inkl") && excerpt.includes("Orchard"), excerpt);
  // Bodies without links get the 1.8.0 snippet.
  assert.deepEqual(linkSafeSnippet("plain nice text", "nice"), buildHighlight("plain nice text", "nice"));
  assert.deepEqual(linkSafeSnippet("plain text", "zzz"), buildExcerpt("plain text"));
});

test("an engine highlight that starts inside a destination is rebuilt", () => {
  const partial = [
    {
      path: "markdown",
      texts: [
        { value: "…77bcf86cd799439011) is a ", type: "text" as const },
        { value: "nice", type: "hit" as const },
        { value: " orchard", type: "text" as const },
      ],
    },
  ];
  const body = `Prune [Orchard](inkleaf:note/${ID}) is a nice orchard`;
  const text = linkSafeHighlights(body, "nice", partial)[0].texts.map((t) => t.value).join("");
  assert.ok(!/[0-9a-f]{6}/.test(text), text);
  // A highlight that is already label text is kept.
  const fine = [{ path: "markdown", texts: [{ value: "Orchard is a ", type: "text" as const }, { value: "nice", type: "hit" as const }] }];
  assert.equal(linkSafeHighlights(body, "nice", fine), fine);
});

test("Atlas-style highlights with raw link syntax are rebuilt from labels", () => {
  const highlights = [
    { path: "title", texts: [{ value: "Pruning", type: "hit" as const }] },
    {
      path: "markdown",
      texts: [
        { value: "Prune the [Orchard ", type: "text" as const },
        { value: "ledger", type: "hit" as const },
        { value: `](inkleaf:note/${ID})`, type: "text" as const },
      ],
    },
  ];
  const safe = linkSafeHighlights(linked, "ledger", highlights);
  assert.deepEqual(safe[0], highlights[0]);
  const text = safe[1].texts.map((t) => t.value).join("");
  assert.ok(text.startsWith("Prune the Orchard ledger before spring"));
  assert.ok(!text.includes(ID));
  assert.ok(safe[1].texts.some((t) => t.type === "hit" && t.value === "ledger"));
  // Unaffected highlights are returned as they are.
  const clean = [highlights[0]];
  assert.equal(linkSafeHighlights(linked, "pruning", clean), clean);
});

test("renaming a destination or rebuilding the index makes no provider calls", async () => {
  const db = getSqlite();
  db.exec("DELETE FROM notes");
  const target = await notes.createNote({
    title: "Orchard ledger",
    markdown: "Ledger body",
    tags: [],
    notebookId: "default",
  });
  const source = await notes.createNote({
    title: "Pruning",
    markdown: `See [Orchard ledger](inkleaf:note/${target._id}).`,
    tags: [],
    notebookId: "default",
  });
  links.setLinkParser(async (markdown) => links.parseInline(markdown));
  await links.drainLinkIndex();
  const c = collection();
  const sent: string[] = [];
  const embed = async (text: string) => {
    sent.push(text);
    return [1, 2, 3];
  };
  await pushDirtyNotes(c);
  await pushPendingEmbeddings(c, embed);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((text) => !text.includes(target._id)));
  assert.ok(sent.includes("Pruning\n\nSee Orchard ledger."));

  // Rename the destination: only its own content is embedded again.
  sent.length = 0;
  await notes.updateNote(target._id, { title: "Ledger, renamed" });
  await links.drainLinkIndex();
  await pushDirtyNotes(c);
  await pushPendingEmbeddings(c, embed);
  assert.deepEqual(sent, ["Ledger, renamed\n\nLedger body"]);

  // A full index rebuild touches no note, flag or provider.
  sent.length = 0;
  const before = db.prepare("SELECT id, updated_at, dirty, embedding_pending FROM notes ORDER BY id").all();
  links.rebuildLinkIndex();
  await links.drainLinkIndex();
  await pushDirtyNotes(c);
  await pushPendingEmbeddings(c, embed);
  assert.deepEqual(sent, []);
  assert.deepEqual(
    db.prepare("SELECT id, updated_at, dirty, embedding_pending FROM notes ORDER BY id").all(),
    before,
  );
  assert.equal(
    links.getNoteLinks(target._id)?.backlinkCount,
    1,
  );
  assert.equal(source._id.length, 24);
  links.setLinkParser(null);
});

test("a hit deep inside a long paragraph keeps its highlight", async () => {
  const { linkSafeHighlights } = await import("../src/services/snippet.js");
  const link = `[Pears](inkleaf:note/${"a".repeat(24)}) `;
  const filler = "Soil and rain. ".repeat(700);
  const broken = [{ path: "markdown", texts: [{ value: "a](inkleaf:note/", type: "text" as const }] }];
  // The next line break is just after the hit, far after it, or absent.
  for (const rest of ["\n\nEnd", filler + "\n\nEnd", filler]) {
    const texts = linkSafeHighlights(link + filler + "quince " + rest, "quince", broken).flatMap((h) => h.texts);
    assert.deepEqual(texts.filter((t) => t.type === "hit").map((t) => t.value), ["quince"]);
    assert.ok(!texts.some((t) => t.value.includes("inkleaf:")));
  }
});

test("a snippet never starts or ends inside a link", async () => {
  const { linkSafeSnippet } = await import("../src/services/snippet.js");
  const id = "0123456789abcdef01234567";
  // Padding between the links and the hit moves the cut through every place in
  // a link. The hit is found only in a link's ID, so the excerpt starts there.
  for (const label of ["Fig", "a [b] c", "a \\] c", "word ".repeat(84).trim()]) {
    const link = `[${label}](inkleaf:note/${id}) `;
    for (let shift = 0; shift < link.length; shift++) {
      const pad = "y".repeat(shift) + " ";
      const body =
        "lorem ipsum ".repeat(500) +
        link.repeat(Math.ceil(4600 / link.length)) +
        pad +
        `[Fig](inkleaf:note/ffff${id.slice(4)})` +
        pad +
        link.repeat(Math.ceil(4600 / link.length));
      const shown = linkSafeSnippet(body, "ffff").flatMap((h) => h.texts.map((t) => t.value)).join("");
      assert.ok(!/inkleaf:|[0-9a-f]{8}/.test(shown), `${label.slice(0, 9)} ${shift}: ${shown.slice(0, 200)}`);
    }
  }
});
