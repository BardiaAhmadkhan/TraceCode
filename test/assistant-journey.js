import {
  openProjectView,
  deskClick,
  openDetails,
  closeDetails,
  chooseAssistant,
} from './conversation-steps.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { accessibility } from './workbench-design.js';
export async function assistantJourney(page, shots, before = false, state) {
  const click = (name) => deskClick(page, name);
  const capture = async (name) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    if (shots) await page.screenshot({ path: path.join(shots, name + '-wide.png'), scale: 'css' });
    if (!before) {
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        name + ' fits the desktop',
      );
      await accessibility(page, name);
    }
  };
  if (shots) await mkdir(shots, { recursive: true });
  await click('Assistants');
  await page
    .locator(before ? '#client-state' : '#connection-list')
    .getByText(/Installed|Signed|sign in|not found/i)
    .first()
    .waitFor();
  await capture('connections');
  await click('Back to open project');
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  const frame = page.frameLocator('#application-frame');
  await frame.getByRole('button', { name: 'Advance orbit' }).waitFor();
  const reference = before ? null : await frame.locator('main').screenshot({ scale: 'css' });
  await click('Coding desk');
  await capture('empty');
  if (!before) {
    await page.locator('#task').fill('Rename the Advance orbit button to Launch probe.');
    assert.equal(await page.locator('#chat-key').innerText(), 'Enter to send');
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const prompt = await page.locator('#request-text').innerText();
    assert.match(prompt, /Launch probe/);
    assert.match(prompt, /index\.html/);
    assert.match(prompt, /Current wording in source/);
    await click('Close preview');
    await closeDetails(page);
  }
  await page.locator('#task').fill('Make the Advance orbit button easier to read on a narrow screen.');
  if (before) assert.equal(await page.locator('#preview-task').isDisabled(), true);
  else {
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    assert.match(await page.locator('#request-text').innerText(), /Look and layout/);
    assert.match(await page.locator('#request-text').innerText(), /game\.js|index\.html/);
    await click('Close preview');
    await click('Add a success check');
    await closeDetails(page);
    await page.locator('#outcome').fill('The label stays readable at 390 pixels.');
    await page
      .locator('#reference-file')
      .setInputFiles({ name: 'Orbit panel.png', mimeType: 'image/png', buffer: reference });
    await page
      .locator('#reference-name')
      .getByText(/Orbit panel/)
      .waitFor();
    await click('View attached image');
    await page.waitForFunction(
      (width) => document.querySelector('#full-reference').naturalWidth === width,
      reference.readUInt32BE(16),
    );
    await click('Close image');
  }
  await click('Choose in preview');
  if (!before) await page.locator('.pick-tray[data-ready=true]').waitFor();
  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await click('Use 1 item');
  await openDetails(page);
  await page.getByRole('heading', { name: 'Source ranges' }).waitFor();
  if (!before) {
    await page.locator('#brief-evidence').getByText('Preview at selection').waitFor();
    assert.equal(
      await page.locator('#outcome').inputValue(),
      'The label stays readable at 390 pixels.',
    );
  }
  await capture('visual');
  await click('Preview request');
  await page.locator('#request-text').waitFor();
  if (!before) {
    const raw = await page.locator('#request-text').innerText();
    assert.match(raw, /Measured in the selected preview/);
    assert.match(raw, /Matched style rule/);
    assert.match(raw, /reference image/i);
  }
  if (shots)
    await writeFile(path.join(shots, 'request.txt'), await page.locator('#request-text').innerText());
  if (before) return;
  await click('Close preview');
  await click('Inspect at 390 px');
  assert.equal(Math.round((await page.locator('#application-frame').boundingBox()).width), 390);
  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await click('Use 1 item');
  await openDetails(page);
  await page.getByText(/390 × .*px · button/).waitFor();
  assert.match(await page.locator('#task').inputValue(), /easier to read/);
  await closeDetails(page);
  await page.locator('#outcome').fill('The bearing must advance once per click.');
  await page
    .locator('#task')
    .fill('Find out why advanceOrbit fails to update the bearing. Trace the handler.');
  await openDetails(page);
  await page
    .locator('#chat-context-dialog')
    .getByRole('button', { name: 'Record in preview', exact: true })
    .click();
  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await click('Attach recording');
  await openDetails(page);
  await page.locator('#brief-evidence').getByText('Recorded execution').waitFor();
  assert.match(await page.locator('#task').inputValue(), /fails to update/);
  await closeDetails(page);
  await page.locator('#task').fill('Could you tell me what happens if I press Advance orbit?');
  assert.match(await page.locator('#chat-key').innerText(), /Answer only/);
  assert.equal(
    await page.locator('#task-approach,#delivery,#source-scope,#call-mode,#context-budget').count(),
    0,
  );
  await chooseAssistant(page, 'codex');
  await click('Send');
  const answer = page.locator('.chat-assistant .chat-prose').first();
  await answer.waitFor({ timeout: 90000 });
  assert.match(await answer.innerText(), /advanceOrbit/);
  await capture('answer');
  await answer.getByRole('button', { name: 'game.js:22' }).click();
  await page.locator('.source-number[aria-current][data-line="22"]').waitFor();
  await capture('source');
  await click('Coding desk');
  await page.locator('#task').fill('Which part should I check first?');
  await click('Send');
  await page.locator('.chat-turn').nth(1).locator('.chat-prose').waitFor({ timeout: 90000 });
  await click('Recent requests');
  await page.locator('#history-list summary').filter({ hasText: 'Which part' }).click();
  await page.locator('#history-list .history-entry[open] .past-answer summary').click();
  await capture('history');
  await page
    .locator('#history-list .history-entry[open]')
    .getByRole('button', { name: 'Reuse wording' })
    .click();
  assert.equal(await page.locator('#task').inputValue(), 'Which part should I check first?');
  await click('Recent requests');
  await page.locator('#history-list .history-entry').last().locator('summary').first().click();
  await page
    .locator('#history-list .history-entry[open]')
    .getByRole('button', { name: 'Forget request' })
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll('#history-list .history-entry').length === 1,
  );
  await click('Close');
  await chooseAssistant(page, 'claude');
  assert.equal(await page.locator('.chat-turn').count(), 0);
  await page.locator('#task').fill('Is there a way to change how far the orbit moves?');
  assert.match(await page.locator('#chat-key').innerText(), /Answer only/);
  await click('Send');
  await page.locator('.chat-assistant .chat-prose').waitFor({ timeout: 90000 });
  await page.locator('#task').fill('Please pause this fixture before answering.');
  await click('Send');
  await click('Stop reply');
  await page
    .getByRole('region', { name: 'Messages' })
    .getByText('Reply stopped.', { exact: true })
    .waitFor();

  const root = path.join(state, 'Membership');
  await mkdir(root);
  await writeFile(
    path.join(root, 'index.html'),
    '<h1>Membership</h1><a href="billing.html">Billing</a><a href="contact.html">Contact details</a><a href="wide.html">Bookings</a>',
  );
  await writeFile(path.join(root, 'billing.html'), '<h1>Billing</h1>\n<button>Save</button>');
  await writeFile(path.join(root, 'contact.html'), '<h1>Contact details</h1>\n<button>Save</button>');
  const wide =
    '<h1>Bookings</h1><!--' +
    'x'.repeat(17550) +
    '--><button data-handler="reserveRoom">Reserve now</button><!--' +
    'y'.repeat(12500) +
    'BOOKING_UNRELATED_GAP' +
    'z'.repeat(12500) +
    '--><button data-handler="cancelHold">Release hold</button><!--' +
    'k'.repeat(13500) +
    '-->';
  const citedColumn = wide.indexOf('cancelHold') + 1;
  await writeFile(path.join(root, 'wide.html'), wide);
  await click('Change folder');
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await page.frameLocator('#application-frame').getByRole('heading', { name: 'Membership' }).waitFor();
  await click('Coding desk');
  const task = 'Rename the Save button to Keep these details.';
  await page.locator('#task').fill(task);
  const choice = page.getByRole('group', { name: 'Which “Save” do you mean?' });
  await choice.getByRole('button', { name: 'Contact details' }).waitFor();
  await accessibility(page, 'Wording choices');
  await choice.getByRole('button', { name: 'Billing', exact: true }).click();
  // Resolving the chosen screen verifies its current source before committing the selection.
  await page.waitForFunction(
    () => document.querySelector('#selection-title').textContent === 'Billing · Save',
  );
  assert.equal(await page.locator('#task').inputValue(), task);
  assert.equal(await page.locator('#selection-title').innerText(), 'Billing · Save');
  assert.ok(await page.locator('#task').evaluate((e) => document.activeElement === e));
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const selection = await page.locator('#request-text').innerText();
  assert.match(selection, /billing\.html/);
  assert.doesNotMatch(selection, /contact\.html/);
  assert.match(selection, /billing\.html:2:9/);
  await click('Close preview');
  await closeDetails(page);
  await page.getByRole('button', { name: 'Remove selection' }).click();
  await choice.waitFor();
  await page.locator('#task').fill('Rename every “Save” button to “Keep these details”.');
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const all = await page.locator('#request-text').innerText();
  assert.match(all, /billing\.html/);
  assert.match(all, /contact\.html/);
  assert.equal(await choice.isVisible(), false);
  await click('Close preview');
  await closeDetails(page);
  await openProjectView(page, 'work');
  const bookings = page.frameLocator('#application-frame');
  await bookings.getByRole('link', { name: 'Bookings' }).click();
  await bookings.getByRole('button', { name: 'Release hold' }).waitFor();
  await click('Choose items');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await bookings.getByRole('button', { name: 'Reserve now' }).click();
  await bookings.getByRole('button', { name: 'Release hold' }).click();
  await click('Use 2 items');
  const citation = 'wide.html:1:' + citedColumn;
  for (const provider of ['codex', 'claude']) {
    await chooseAssistant(page, provider);
    await page.locator('#task').fill('Explain how the two booking controls work.');
    await click('Send');
    const link = page.getByRole('button', { name: citation, exact: true }).last();
    await link.waitFor({ timeout: 90000 });
    if (provider === 'claude') {
      await page.getByRole('button', { name: 'wide.html:1', exact: true }).last().click();
      const dialog = page.locator('#chat-source-dialog');
      await dialog.waitFor();
      const displayed = await dialog.locator('#chat-source-content').innerText();
      assert.match(displayed, /reserveRoom/);
      assert.match(displayed, /cancelHold/);
      assert.doesNotMatch(displayed, /BOOKING_UNRELATED_GAP/);
      assert.equal(await dialog.getByRole('button', { name: /Open line 1, column/ }).count(), 2);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await link.click();
    }
  }
  const mark = page.locator('.numbered-source .source-point');
  await mark.waitFor();
  assert.equal(await mark.innerText(), 'cancelHold');
  assert.match(
    await page.locator('.source-document-head').innerText(),
    new RegExp('column ' + citedColumn),
  );
  await accessibility(page, 'A cited position on a long source line');
  await click('Add file to request');
  await click('Use 1 file');
  await page.locator('#task').fill('Explain this position.');
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const selected = await page.locator('#request-text').innerText();
  assert.match(selected, /cancelHold/);
  assert.match(selected, /Files selected by the user/);
  await click('Close preview');
}
