// Release rehearsal: the real File menu, the real open and save panels, and
// real file access, against the production capability. See desktop_test.rs
// for the one thing simulated: the user's click on Save or Open.
//
// macOS shows file panels in front of other windows, so this asks first.
//
//   pnpm --filter backend build && node tests/desktop/native.mjs --show-dialogs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { requireDialogsAllowed, startHarness, until } from "./harness.mjs";

requireDialogsAllowed();
const EXPORT = "^Export \\d+ notes?$";
const h = await startHarness();
const { page, root } = h;
// Outside the home folder, like a USB drive or another volume.
const outside = await mkdtemp("/private/tmp/inkleaf-outside-");
const locked = join(root, "locked");
const failures = [];
async function step(name, work) {
  try {
    console.log("ok  ", name, "-", (await work()) ?? "");
  } catch (error) {
    failures.push(name);
    console.log("FAIL", name, "-", error.message);
    console.log("     ", JSON.stringify((await page.read().catch(() => null))?.dialog));
  }
}
const alert = () => until("an error", async () => (await page.read()).alert, 60000);
const dialogText = async () => (await page.read()).dialog ?? "";
const toast = (text) =>
  until(`"${text}"`, async () => (await page.read()).page.includes(text));
const create = (note) =>
  fetch(h.api + "/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags: [], notebookId: "default", ...note }),
  }).then((r) => assert.ok(r.ok, "create note " + r.status));

try {
  await create({ title: "Small note", markdown: "Hello orchard" });
  let quit = await h.launch();

  await step("File menu items", async () => {
    const file = (await page.invoke("desktop_test_menu")).filter(([menu]) => menu === "File");
    assert.deepEqual(file, [
      ["File", "Import Markdown…", "o", true],
      ["File", "Export as Markdown…", "s", true],
      ["File", "Export Library…", "", true],
      ["File", "Import Library…", "", true],
    ]);
    return file.length + " items, all enabled";
  });

  const archive = join(root, "library.zip");
  const previous = Buffer.from("previous archive bytes\n");
  await step("cancelled library save dialog", async () => {
    await writeFile(archive, previous);
    await page.menu("File", "Export Library…");
    await page.click(EXPORT);
    const name = await page.cancelPanel("save");
    assert.match(name, /^inkleaf-library-[\d-]+\.zip$/);
    await page.click(EXPORT); // The options are back.
    await page.cancelPanel("save");
    assert.deepEqual(await readFile(archive), previous);
    return "suggested " + name;
  });
  await step("library export outside the home folder", async () => {
    await page.click(EXPORT);
    await page.answerPanel("save", join(outside, "library.zip"));
    const text = await alert();
    assert.deepEqual(await readdir(outside), []);
    await page.click("^Try again$");
    return text;
  });
  await step("library export to a read-only folder", async () => {
    await mkdir(locked);
    await chmod(locked, 0o555);
    await page.click(EXPORT);
    await page.answerPanel("save", join(locked, "library.zip"));
    const text = await alert();
    assert.deepEqual(await readdir(locked), []);
    await page.click("^Try again$");
    return text;
  });
  await step("library export over an existing file", async () => {
    await page.click(EXPORT);
    await page.answerPanel("save", archive);
    await until("export", async () => /Exported 1 note/.test(await dialogText()));
    assert.equal((await readFile(archive)).subarray(0, 2).toString(), "PK");
    await page.click("^Done$");
    return (await readdir(root)).filter((n) => /partial/.test(n)).length + " temporary files left";
  });

  await step("cancelled library open dialog", async () => {
    await page.menu("File", "Import Library…");
    await page.click("^Choose archive");
    await page.cancelPanel("open");
    await until("the start of the import", async () =>
      /Choose archive/.test(await dialogText()),
    );
  });
  await step("library import from outside the home folder", async () => {
    const copy = join(outside, "copy.zip");
    await writeFile(copy, await readFile(archive));
    await page.click("^Choose archive");
    await page.answerPanel("open", copy);
    await until("review", async () => /copy\.zip holds 1 note/.test(await dialogText()));
    await rm(copy);
    await page.click("^Cancel$");
    return "read through the dialog's grant";
  });

  await step("cancelled Markdown import and export", async () => {
    await page.click("Small note", "[data-note-row]");
    await until("the note", async () => (await page.read()).title === "Small note");
    await page.menu("File", "Export as Markdown…");
    const name = await page.cancelPanel("save");
    await page.menu("File", "Import Markdown…");
    await page.cancelPanel("open");
    return "suggested " + name;
  });
  const markdown = join(outside, "small.md");
  await step("Markdown export and import outside the home folder", async () => {
    await page.menu("File", "Export as Markdown…");
    await page.answerPanel("save", markdown);
    const text = await until("the file", () => readFile(markdown, "utf8").catch(() => ""));
    assert.match(text, /Hello orchard/);
    await writeFile(markdown, "# Imported from disk\n\nBody\n");
    await page.menu("File", "Import Markdown…");
    await page.answerPanel("open", markdown);
    await toast("Imported from disk");
  });
  await step("Markdown export to a read-only folder", async () => {
    await page.menu("File", "Export as Markdown…");
    await page.answerPanel("save", join(locked, "small.md"));
    await toast("Couldn’t export this note. Check the destination.");
    assert.deepEqual(await readdir(locked), []);
  });
  await quit();

  // The app may not write past 4 MB of any file, so the operating system
  // fails a larger write part-way, like a disk that fills up.
  const noise = (mb) => randomBytes(mb * 768 * 1024).toString("base64");
  for (let i = 0; i < 3; i++) await create({ title: "Noise " + i, markdown: noise(4) });
  await create({ title: "Too big to write", markdown: noise(4.9) });
  quit = await h.launch({ maxFileKb: 4096 });
  await step("library write that fails part-way", async () => {
    await writeFile(archive, previous);
    await page.menu("File", "Export Library…");
    await page.click(EXPORT);
    await page.answerPanel("save", archive);
    const text = await alert();
    assert.deepEqual(await readFile(archive), previous);
    assert.deepEqual((await readdir(root)).filter((n) => /partial/.test(n)), []);
    await page.click("^Close$");
    return text;
  });
  await step("Markdown write that fails part-way", async () => {
    const target = join(root, "existing.md");
    await writeFile(target, "previous note\n");
    await page.click("Too big to write", "[data-note-row]");
    await until("the note", async () => (await page.read()).title === "Too big to write", 60000);
    await page.menu("File", "Export as Markdown…");
    await page.answerPanel("save", target);
    await toast("Couldn’t export this note. Check the destination.");
    const after = await readFile(target);
    assert.equal(after.toString("utf8", 0, 40), "previous note\n", `existing file replaced by ${after.length} partial bytes`);
    assert.deepEqual((await readdir(root)).filter((n) => /partial/.test(n)), []);
  });
  await step("direct Markdown write that fails part-way says so", async () => {
    await page.menu("File", "Export as Markdown…");
    await page.answerPanel("save", join(outside, "big.md"));
    await toast("The file you chose may be incomplete.");
  });
  await quit();
} finally {
  await chmod(locked, 0o755).catch(() => {});
  await h.stop();
  await rm(outside, { recursive: true, force: true });
}
if (failures.length) {
  console.log("Failed:", failures.join("; "));
  process.exitCode = 1;
}
