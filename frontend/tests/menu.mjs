/**
 * Chooses an action from the header's "More actions" menu. Not by role: that
 * takes 20 seconds beside a sidebar of 10,000 notes.
 */
export async function chooseAction(page, name) {
  await page.locator('header button[aria-label="More actions"]').click();
  await page.locator("header [role=menuitem]", { hasText: name }).click();
}
