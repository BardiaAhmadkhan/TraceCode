import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deskClick, closeDetails, chooseAssistant } from './conversation-steps.js';

export async function refactorJourney(page, state, clients = false) {
  const dir = path.join(state, 'Booking project');
  await mkdir(dir);
  const write = (file, text) => writeFile(path.join(dir, file), text);
  const room = (caption) =>
    '<form id="room-request">\n<button id="reserve" data-action="hold-room">' +
    caption +
    '</button>\n</form>';
  const help = '<button id="help">Contact support</button>';
  await write(
    'index.html',
    '<main><h1>Reservations</h1>\n' + room('Reserve a room') + '\n' + help + '\n</main>',
  );
  const click = (name) => deskClick(page, name),
    frame = page.frameLocator('#application-frame');
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(dir);
  await click('Open folder');
  await frame.getByRole('button', { name: 'Reserve a room' }).waitFor();
  await click('Choose items');
  await frame.getByRole('button', { name: 'Reserve a room' }).click();
  await frame.getByRole('button', { name: 'Contact support' }).click();
  await click('Use 2 items');
  await closeDetails(page);
  const draft = 'Change the selected controls to make them easier to read.';
  const field = page.locator('#task');
  await field.fill(draft);
  await write('index.html', '<main><h1>Reservations</h1>\n' + help + '\n</main>');
  await write(
    'guest.html',
    '<main>\n<h1>Guest bookings</h1>\n' + room('Guest reservation') + '\n</main>',
  );
  await write(
    'staff.html',
    '<main>\n<h1>Staff bookings</h1>\n' + room('Staff reservation') + '\n</main>',
  );
  async function preview() {
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const text = await page.locator('#request-text').innerText();
    await click('Close preview');
    return text;
  }
  const partial = await preview();
  assert.match(partial, /current source unresolved/);
  assert.match(partial, /Contact support/);
  assert.doesNotMatch(partial, /Guest reservation|Staff reservation|guest\.html|staff\.html/);
  await click('Review selection');
  const locations = page.getByRole('group', { name: /Which location contains/ });
  assert.match(await locations.innerText(), /Reserve a room/i);
  assert.equal(await page.locator('#start-task').isEnabled(), false);
  await locations.getByRole('button', { name: 'Staff bookings', exact: true }).click();
  await locations.waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), draft);
  const chosen = await preview();
  assert.match(chosen, /Staff reservation/);
  assert.match(chosen, /Contact support/);
  assert.doesNotMatch(chosen, /Guest reservation|guest\.html/);
  await closeDetails(page);
  const updated =
    '<!-- later revision -->\n<main>\n<h1>Staff bookings</h1>\n' +
    room('Hold for operations') +
    '\n</main>';
  await write('staff.html', updated);
  const newer = await preview();
  assert.match(newer, /current staff\.html:5/);
  assert.match(newer, /Hold for operations/);
  await closeDetails(page);
  if (clients) {
    for (const id of ['codex', 'claude']) {
      await chooseAssistant(page, id);
      await field.fill('What does my chosen booking control say?');
      await click('Send');
      const answer = page
        .locator('.chat-assistant .chat-prose')
        .filter({ hasText: 'The chosen control reads Hold for operations.' })
        .last();
      try {
        await answer.waitFor({ timeout: 45000 });
      } catch (e) {
        console.error(
          'Booking reply state',
          id,
          (await page.locator('.chat-turn').allInnerTexts()).map((v) => v.slice(-700)),
          await page.locator('#desk-message').innerText(),
        );
        throw e;
      }
      await answer.getByRole('button', { name: 'staff.html:5', exact: true }).click();
      const dialog = page.locator('#chat-source-dialog');
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /Hold for operations/);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    }
  }
  console.log(
    'The desktop resolved two moved copies by screen name, preserved the other selected control and the draft, and located a subsequent edit to the chosen file.',
  );
}
