// Keeps the interface inside the design system: colors only by token, sizes
// only from the lists, and every text pair readable in both themes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src", import.meta.url));
const files = readdirSync(src, { recursive: true })
  .filter((name) => /\.(tsx|ts|css)$/.test(name))
  .map((name) => ({ name, text: readFileSync(join(src, name), "utf8") }));
const globals = files.find((f) => f.name.endsWith("globals.css")).text;
const components = files.filter((f) => f.name.endsWith(".tsx"));

const block = (selector) => {
  const at = globals.indexOf(`\n${selector} {`);
  const body = globals.slice(at, globals.indexOf("\n}", at));
  return Object.fromEntries([...body.matchAll(/--(ink-[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]));
};
const themes = { light: block(":root"), dark: block(".dark") };

/** Every match of a pattern in the components, as "file: match". */
const found = (pattern, allowed = () => false) =>
  components.flatMap(({ name, text }) =>
    [...text.matchAll(pattern)].filter((m) => !allowed(m)).map((m) => `${name}: ${m[0].trim()}`),
  );

test("both themes define the same tokens, and every token used exists", () => {
  assert.deepEqual(Object.keys(themes.light).sort(), Object.keys(themes.dark).sort());
  const known = new Set(Object.keys(themes.light));
  const unknown = files.flatMap(({ name, text }) => [
    ...[...text.matchAll(/var\(--(ink-[a-z-]+)\)/g)].map((m) => m[1]),
    ...(name.endsWith(".tsx")
      ? [...text.matchAll(/\b(?:bg|text|border|outline|ring|fill|from|to)-(ink-[a-z-]+)/g)].map((m) => m[1])
      : []),
  ].filter((token) => !known.has(token)).map((token) => `${name}: ${token}`));
  assert.deepEqual(unknown, []);
});

test("components use tokens, not palette colors or faded tokens", () => {
  const palette =
    /\b(?:bg|text|border|outline|ring|fill|from|to)-(?:(?:white|black)\b|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+|ink-[a-z-]+\/\d+|\[#)/g;
  assert.deepEqual(found(palette), []);
});

test("sizes come from the lists", () => {
  // 12, 13, 14, 18 and 24px text.
  assert.deepEqual(found(/\btext-(?:\[|base\b|xl\b|[3-9]xl\b)/g), []);
  // 4, 8 and 12px corners, and round ends.
  assert.deepEqual(found(/\brounded(?![-\w])|\brounded-(?:[a-z]{1,2}-)?(?!sm\b|lg\b|xl\b|full\b)[\w[]+/g), []);
  // 2, 4, 8, 12, 16 and 24px gaps. A dialog's distance from the top of the
  // window is a position, so `vh` is fine.
  const gaps = new Set(["0", "0.5", "1", "2", "3", "4", "6", "auto"]);
  assert.deepEqual(
    found(/(?<=["'`\s:-])(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-x|space-y)-([\w.]+|\[[^\]]+\])(?=["'`\s])/g, (m) => gaps.has(m[1]) || /^\[\d+vh\]$/.test(m[1])),
    [],
  );
  // 14 and 16px icons. The logo on the empty screen is a drawing.
  assert.deepEqual(found(/<(\w+)[^<>]*?\bsize=\{(\d+)\}/g, (m) => m[1] === "InkleafLogo" || ["14", "16"].includes(m[2])), []);
});

test("text and outlines are readable in both themes", () => {
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const grounds = ["bg", "raised", "selected"];
  const pairs = [
    ...["text", "body", "quiet", "accent-text"].flatMap((t) => grounds.map((g) => [t, g, 4.5])),
    ...["danger-text", "warning-text"].flatMap((t) => ["bg", "raised"].map((g) => [t, g, 4.5])),
    ["text", "mark", 4.5],
    ["body", "mark", 4.5],
    ["on-accent", "accent", 4.5],
    ["on-accent", "accent-hover", 4.5],
    ["on-danger", "danger", 4.5],
    ["on-danger", "danger-hover", 4.5],
    ...["bg", "raised"].map((g) => ["edge", g, 3]),
    ...grounds.map((g) => ["focus", g, 3]),
    ["accent", "bg", 3],
  ];
  const low = Object.entries(themes).flatMap(([theme, colors]) =>
    pairs
      .map(([a, b, needed]) => ({ a, b, needed, ratio: contrast(colors[`ink-${a}`], colors[`ink-${b}`]) }))
      .filter(({ ratio, needed }) => ratio < needed)
      .map(({ a, b, needed, ratio }) => `${theme}: ${a} on ${b} is ${ratio.toFixed(2)}, needs ${needed}`),
  );
  assert.deepEqual(low, []);
});
