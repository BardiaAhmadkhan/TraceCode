import assert from 'node:assert/strict';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { deskClick, closeDetails, chooseAssistant } from './conversation-steps.js';

export async function sequenceJourney(page, state, clients = false) {
  const root = path.join(state, 'Reservations desk');
  await mkdir(path.join(root, 'operations'), { recursive: true });
  const write = (file, text) => writeFile(path.join(root, file), text);
  const room = (id, label) =>
    '<main>\n<h1>Room desk</h1>\n<form id="reservation">\n<button id="' +
    id +
    '" data-action="book-room" aria-controls="room-details">' +
    label +
    '</button>\n</form>\n</main>';
  const profile = (heading, id, label) =>
    '<main>\n<h1>' +
    heading +
    '</h1>\n<form id="profile">\n<button id="' +
    id +
    '" aria-label="' +
    label +
    '" data-action="persist-profile" aria-controls="profile-summary">' +
    label +
    '</button>\n</form>\n</main>';
  await write('index.html', room('reserve', 'Book a room'));
  const click = (name) => deskClick(page, name);
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const control = page.frameLocator('#application-frame').getByRole('button', { name: 'Book a room' });
  await control.waitFor();
  await click('Choose items');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await control.click();
  await click('Use 1 item');
  await closeDetails(page);
  const field = page.locator('#task');
  const task = 'Explain this booking action.';
  await field.fill(task);
  async function preview() {
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const text = await page.locator('#request-text').innerText();
    await click('Close preview');
    return text;
  }
  assert.match(await preview(), /Book a room/);
  await write('index.html', '<main><h1>Daily overview</h1></main>');
  await write('booking.html', room('reserve', 'Confirm room'));
  assert.match(await preview(), /current booking\.html:4/);
  await rename(path.join(root, 'booking.html'), path.join(root, 'operations/room.html'));
  await write('index.html', room('reserve', 'Book a room'));
  await write(
    'operations/room.html',
    '<!-- moved again -->\n' + room('assign-suite', 'Record an arrival'),
  );
  const latest = await preview();
  assert.match(latest, /last verified booking\.html:4/);
  assert.match(latest, /current operations\/room\.html:5/);
  assert.match(latest, /Record an arrival<\/button>/);
  assert.doesNotMatch(latest, /Book a room<\/button>|Confirm room<\/button>/);
  assert.equal(await field.inputValue(), task);
  const why = page
    .locator('#brief-evidence details')
    .filter({ hasText: 'How the selection was matched' });
  await why.locator('summary').click();
  assert.match(await why.innerText(), /booking\.html.*operations\/room\.html/s);
  await closeDetails(page);
  await page.getByRole('button', { name: 'Remove selection', exact: true }).click();
  await write('guest.html', profile('Guest details', 'save', 'Save'));
  await write('staff.html', profile('Staff details', 'save', 'Save'));
  const wording = 'Rename the Save button to Keep changes.';
  await field.fill(wording);
  const chooser = page.getByRole('group', { name: 'Which “Save” do you mean?' });
  await chooser.getByRole('button', { name: 'Staff details', exact: true }).waitFor();
  assert.equal(await chooser.getByRole('button').count(), 2);
  assert.equal(await page.locator('#start-task').isEnabled(), false);
  await chooser.getByRole('button', { name: 'Staff details', exact: true }).click();
  const chosen = await preview();
  assert.match(chosen, /staff\.html/);
  assert.doesNotMatch(chosen, /Guest details/);
  assert.equal(await field.inputValue(), wording);
  await rename(path.join(root, 'staff.html'), path.join(root, 'operations/profile.html'));
  await write(
    'operations/profile.html',
    '<!-- assignments -->\n' + profile('Staff operations', 'apply', 'Keep duty profile'),
  );
  const moved = await preview();
  assert.match(moved, /current operations\/profile\.html:5/);
  await closeDetails(page);
  await write('staff.html', profile('Old path', 'save', 'Export old accounts'));
  await rename(path.join(root, 'guest.html'), path.join(root, 'public.html'));
  if (clients) {
    for (const id of ['codex', 'claude']) {
      await chooseAssistant(page, id);
      await field.fill('Which profile action is selected after these moves?');
      await click('Send');
      const reply = page
        .locator('.chat-assistant .chat-prose')
        .filter({ hasText: 'The selected action reads Keep duty profile.' })
        .last();
      await reply.waitFor({ timeout: 90000 });
      await reply.getByRole('button', { name: 'operations/profile.html:5', exact: true }).click();
      const dialog = page.locator('#chat-source-dialog');
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /Keep duty profile/);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    }
  } else {
    await field.fill('Which profile action is selected after these moves?');
    const result = await preview();
    assert.match(result, /Keep duty profile<\/button>/);
    assert.doesNotMatch(result, /Export old accounts<\/button>|Guest details/);
  }
  console.log(
    'Desktop verified a two-move selection, reuse of its original path, distinct visible wording choices and a subsequent move of the chosen screen.',
  );
}
