export async function openDetails(page) {
  const dialog = page.locator('#chat-context-dialog');
  if (await dialog.isVisible()) return;
  await page.locator('#chat-add').click();
  await page.getByRole('button', { name: 'Request details', exact: true }).click();
  await dialog.waitFor();
}
export async function closeDetails(page) {
  if (await page.locator('#chat-context-dialog').isVisible())
    await page.locator('#chat-close-context').click();
}
export async function openProjectView(page, view) {
  await closeDetails(page);
  await page.locator('#project-nav [data-tab="' + view + '"]').click();
}
export async function menuAction(page, name) {
  await closeDetails(page);
  await page.locator('#chat-add').click();
  await page.locator('#chat-add-menu').getByRole('button', { name, exact: true }).click();
}
export async function chooseAssistant(page, id) {
  await closeDetails(page);
  await page.locator('#chat-provider').click();
  await page.locator('#client').selectOption(id);
  await page.locator('#chat-close-options').click();
}
export async function deskClick(page, name) {
  const button = page.getByRole('button', { name, exact: true });
  const details = page.locator('#chat-context-dialog');
  // Project and source views can have a visible action with the same name as
  // an item in the coding desk's closed Add menu.
  if (
    (await details.count()) &&
    ((await details.isVisible()) || (await page.locator('#coding').isVisible()))
  ) {
    const within = details.getByRole('button', { name, exact: true, includeHidden: true });
    const menu = page
      .locator('#chat-add-menu')
      .getByRole('button', { name, exact: true, includeHidden: true });
    if (await within.count()) {
      await openDetails(page);
      await details.getByRole('button', { name, exact: true }).click();
      return;
    } else if (await menu.count()) {
      await menuAction(page, name);
      return;
    } else if (await details.isVisible()) await closeDetails(page);
  }
  await button.click();
}
