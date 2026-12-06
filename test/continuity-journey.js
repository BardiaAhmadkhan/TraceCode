import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { deskClick, closeDetails, chooseAssistant } from './conversation-steps.js';
export async function continuityJourney(page, state, clients = false) {
  const root = path.join(state, 'Reservations'),
    file = path.join(root, 'index.html');
  await mkdir(root);
  const initial = '<main>\n<h1>Rooms</h1>\n<button id="reserve">Reserve a room</button>\n</main>';
  await writeFile(file, initial);
  const click = (name) => deskClick(page, name),
    frame = page.frameLocator('#application-frame');
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const button = frame.getByRole('button', { name: 'Reserve a room' });
  await button.waitFor();
  await click('Choose items');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await button.click();
  await click('Use 1 item');
  await closeDetails(page);
  const draft = 'Explain this button and what it does.';
  await page.locator('#task').fill(draft);
  async function preview() {
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const text = await page.locator('#request-text').innerText();
    await click('Close preview');
    return text;
  }
  assert.match(await preview(), /Reserve a room/);
  await writeFile(
    file,
    '<!-- appended to the project after selection -->\n' +
      initial.replace('Reserve a room', 'Confirm booking'),
  );
  const next = await preview();
  assert.match(next, /current index.html:4/);
  assert.match(next, /4 \| .*Confirm booking/);
  await page.locator('#brief-evidence').getByText('Updated selection', { exact: true }).waitFor();
  await closeDetails(page);
  assert.equal(await page.locator('#task').inputValue(), draft);
  if (clients) {
    await writeFile(
      file,
      '<!-- updated again -->\n' + initial.replace('Reserve a room', 'Hold this room'),
    );
    for (const id of ['codex', 'claude']) {
      await chooseAssistant(page, id);
      await page.locator('#task').fill('What does the selected control say now?');
      await click('Send');
      const reply = page
        .locator('.chat-assistant .chat-prose')
        .filter({ hasText: 'The current control reads Hold this room.' })
        .last();
      await reply.waitFor({ timeout: 90000 });
      await reply.getByRole('button', { name: 'index.html:4', exact: true }).click();
      const dialog = page.locator('#chat-source-dialog');
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /Hold this room/);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    }
  }
  await page.getByRole('button', { name: 'Remove selection' }).click();
  await writeFile(path.join(root, 'renewal.ts'), 'export const ivoryBeaconRenewal = 1;\n');
  await page.locator('#task').fill('Explain ivoryBeaconRenewal in renewal.ts.');
  assert.match(await preview(), /ivoryBeaconRenewal = 1/);
  await page.locator('.range-row button').filter({ hasText: 'renewal.ts' }).first().click();
  const area = page.getByLabel('Working source');
  await area.waitFor();
  assert.match(await area.inputValue(), /ivoryBeaconRenewal = 1/);
  await area.fill('export const ivoryBeaconRenewal = 2;\n');
  await area.press('Control+s');
  await page.getByText(/Saved to the working folder/).waitFor();
  assert.match(await readFile(path.join(root, 'renewal.ts'), 'utf8'), /Renewal = 2/);
  console.log(
    'A live preview selection followed a changed caption and line without reopening the project. The same draft survived. A newly created file was found, opened, edited and saved from its request.',
  );
}
