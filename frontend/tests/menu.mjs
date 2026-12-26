/** Chooses an action from the header's "More actions" menu. */
export async function chooseAction(page, name) {
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name }).click();
}
