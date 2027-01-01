// Shared dialogs and controls: what Return does, what has a name, and which
// shortcuts a browser shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { api, openApp, reset } from "./import-helpers.mjs";
import { chooseAction } from "./menu.mjs";

const focused = (page) => page.evaluate(() => document.activeElement?.textContent?.trim());

test("Return never confirms a permanent deletion, and focus stays in the dialog", async (t) => {
  reset();
  const note = await api("/notes", "POST", { title: "Kept", markdown: "Body" });
  await api(`/notes/${note._id}`, "DELETE");
  const page = await openApp(t);
  await page.locator("aside button", { hasText: "Trash" }).click();

  const empty = page.getByRole("button", { name: "Empty", exact: true });
  await empty.click();
  const dialog = page.getByRole("alertdialog", { name: "Empty Trash" });
  await dialog.getByText("This deletes 1 note for good.").waitFor();
  assert.equal(await focused(page), "Cancel");
  await page.keyboard.press("Tab");
  assert.equal(await focused(page), "Empty Trash");
  await page.keyboard.press("Tab");
  assert.equal(await focused(page), "Cancel");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal((await api("/notes/trash")).length, 1);
  assert.ok(await empty.evaluate((el) => el === document.activeElement));
});

test("a tag's remove button has a name and room to press", async (t) => {
  reset();
  await api("/notes", "POST", { title: "Tagged", markdown: "Body", tags: ["garden"] });
  const page = await openApp(t);
  await page.locator("[data-note-row]").click();
  const remove = page.getByRole("button", { name: "Remove tag garden" });
  const box = await remove.boundingBox();
  assert.ok(box.width >= 24 && box.height >= 24, `${box.width} by ${box.height}`);
  await remove.click();
  await remove.waitFor({ state: "detached" });
});

test("a browser shows only the shortcuts that work in it", async (t) => {
  reset();
  const page = await openApp(t);
  await page.getByRole("button", { name: "More actions" }).click();
  const item = page.getByRole("menuitem", { name: /Import Markdown file/ });
  assert.equal(await item.locator("kbd").count(), 0);
  await page.keyboard.press("Escape");
  await chooseAction(page, "Keyboard shortcuts");
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await dialog.getByText("New note").waitFor();
  assert.equal(await dialog.getByText("Import Markdown file").count(), 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
});
