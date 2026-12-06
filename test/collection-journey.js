import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  openProjectView,
  deskClick,
  openDetails,
  closeDetails,
  chooseAssistant,
} from './conversation-steps.js';

export async function collectionJourney(page, state, shots, before = false, fixture) {
  const root = path.join(state, 'Dispatch notebook'),
    fc = page.frameLocator('#application-frame');
  const click = (name) => deskClick(page, name),
    choose = async () => {
      await click('Choose items');
      await page.locator('.pick-tray[data-ready=true]').waitFor();
    };
  await fs.mkdir(path.join(root, 'dispatch'), { recursive: true });
  const head = (t) =>
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' +
    t +
    '</title></head><body><main><h1>' +
    t +
    '</h1>\n';
  await fs.writeFile(
    path.join(root, 'index.html'),
    head('Orders') +
      '<button>Reserve</button>\n<button>Dispatch</button>\n<button>Archive</button>\n<a href="dispatch?tab=open" target="_blank">Open dispatch</a>\n</main></body></html>',
  );
  if (before) {
    const file = path.join(root, 'index.html');
    await fs.writeFile(
      file,
      (await fs.readFile(file, 'utf8')).replace('dispatch?tab=open" target="_blank', 'dispatch/'),
    );
  }
  await fs.writeFile(
    path.join(root, 'dispatch', 'index.html'),
    head('Dispatch') +
      '<button>Reserve</button>\n<button>Print label</button>\n<button>Confirm pickup</button>\n<a href="../">Back to orders</a>\n<a href="#priority">Priority view</a>\n<button id="zone">Dispatch zone</button><button id="night">Set night shift</button>\n<script>onhashchange=()=>document.querySelector("#zone").textContent=location.hash?"Priority zone":"Dispatch zone";document.querySelector("#night").onclick=()=>document.querySelector("#zone").textContent="Night shift zone"</script></main></body></html>',
  );
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await fc.getByRole('heading', { name: 'Orders' }).waitFor();
  const pickButtons = async (...names) => {
    for (const name of names) await fc.getByRole('button', { name, exact: true }).click();
  };
  await choose();
  await pickButtons('Reserve', 'Dispatch', 'Archive');
  if (before) {
    await click('Use 3 items');
    await openProjectView(page, 'work');
    await fc.getByRole('link', { name: 'Open dispatch' }).click();
    await fc.getByRole('heading', { name: 'Dispatch' }).waitFor();
    await choose();
    await page.getByRole('button', { name: 'Use 3 items', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Save and keep browsing' }).count(), 0);
    await pickButtons('Print label');
    await page.getByRole('button', { name: 'Use 4 items', exact: true }).waitFor();
    console.log(
      'Reproduced: after navigating to a different page the picker starts with three previous members, counts the next choice as four, and has no save-and-browse action.',
    );
    return;
  }
  const save = () => click('Save and keep browsing');
  const draft = () => page.evaluate(async () => (await import('/studio/coding.js')).selectedItems());
  const shelf = page.getByRole('group', { name: 'Current request' });
  await save();
  await shelf.getByText('1 preview group', { exact: true }).waitFor();
  await fc.getByRole('heading', { name: 'Orders' }).waitFor();
  await click('Review request');
  const message = 'Compare the dispatch controls and the workflow I selected on both pages.';
  await page.locator('#task').fill(message);
  await openProjectView(page, 'work');
  const dispatchLink = fc.getByRole('link', { name: 'Open dispatch' });
  await dispatchLink.focus();
  await dispatchLink.press('Enter');
  await fc.getByRole('heading', { name: 'Dispatch' }).waitFor();
  assert.match(
    await fc.locator('html').evaluate(() => location.pathname + location.search),
    /\/dispatch\/\?tab=open$/,
  );
  await choose();
  assert.equal(await page.locator('.pick-list li').count(), 0);
  await pickButtons('Reserve', 'Print label');
  await save();
  await shelf.getByText('2 preview groups', { exact: true }).waitFor();
  await choose();
  await pickButtons('Print label');
  await click('Browse preview');
  await fc.getByRole('link', { name: 'Back to orders' }).click();
  await fc.getByRole('heading', { name: 'Orders' }).waitFor();
  await click('Resume choosing');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await pickButtons('Archive');
  await fc.locator('body').evaluate(() => location.reload());
  await fc.getByRole('heading', { name: 'Orders' }).waitFor();
  await page.getByRole('button', { name: 'Use 2 items', exact: true }).waitFor();
  await save();
  await shelf.getByText('3 preview groups', { exact: true }).waitFor();
  const early = await draft();
  assert.equal(early.length, 7);
  assert.equal(new Set(early.map((i) => i.batch)).size, 3);
  assert.equal(early[4].elementKey, early[5].elementKey);
  assert.notEqual(early[4].batch, early[5].batch);
  await choose();
  await pickButtons('Dispatch');
  await click('Cancel selection');
  assert.deepEqual(await draft(), early);
  await click('Record workflow');
  await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
  await fc.getByRole('link', { name: 'Open dispatch' }).click();
  await pickButtons('Confirm pickup');
  await page.getByText('2 steps recorded', { exact: true }).waitFor();
  await click('Finish recording');
  await page.getByText('Recorded workflow', { exact: true }).waitFor();
  await save();
  await shelf.getByText('3 preview groups · 1 workflow', { exact: true }).waitFor();
  await choose();
  await pickButtons('Confirm pickup');
  await click('Use 1 item');
  assert.equal(await page.locator('#task').inputValue(), message);
  assert.equal(await page.locator('#draft-attachments > li').count(), 5);
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const handoff = await page.locator('#request-text').innerText();
  assert.match(handoff, /Selected items · 9/);
  for (const [i, indices] of ['1, 2, 3', '4, 5', '6, 7'].entries())
    assert(handoff.includes('Preview group ' + (i + 1) + ' · selected items ' + indices));
  assert(
    handoff.includes('dispatch/index.html') && handoff.includes('Workflow steps in recorded order'),
  );
  await click('Close preview');
  await closeDetails(page);
  await chooseAssistant(page, 'codex');
  await click('Send');
  await page
    .locator('.chat-assistant .chat-prose')
    .getByText(/Received three preview groups/)
    .waitFor({ timeout: 90000 });
  assert(fixture.seen.some((call) => call.kind === 'codex' && call.collection));
  await page.locator('#task').fill('Continue with the remaining selections.');
  await page
    .locator('#draft-attachments')
    .getByRole('button', { name: 'Remove Preview group 2', exact: true })
    .click();
  let kept = await draft();
  assert.equal(kept.length, 7);
  assert(kept.some((i) => i.elementKey === early[5].elementKey && i.batch === early[5].batch));
  await click('Review Preview group 2');
  const group = page.locator('#chosen-items .chosen-group').nth(1);
  await group.getByRole('button', { name: 'Edit group' }).click();
  assert.equal(await page.locator('.pick-list li').count(), 2);
  await page.locator('.pick-list').getByRole('button', { name: 'Remove Archive' }).click();
  await click('Use 1 item');
  kept = await draft();
  assert.equal(kept.filter((i) => i.batch === early[5].batch).length, 1);
  assert.equal(kept.filter((i) => i.batch === early[0].batch).length, 3);
  await click('Choose more in preview');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await pickButtons('Dispatch zone');
  await page.getByRole('button', { name: 'Use 1 item', exact: true }).waitFor();
  await click('Browse preview');
  await fc.getByRole('link', { name: 'Priority view' }).click();
  await fc.getByRole('button', { name: 'Priority zone' }).waitFor();
  await click('Resume choosing');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await pickButtons('Priority zone');
  await page.getByRole('button', { name: 'Use 2 items', exact: true }).waitFor();
  await click('Browse preview');
  await fc.getByRole('button', { name: 'Set night shift' }).click();
  await fc.getByRole('button', { name: 'Night shift zone' }).waitFor();
  await click('Resume choosing');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await pickButtons('Night shift zone');
  await click('Use 3 items');
  const last = (await draft()).slice(-3);
  assert.equal(last[0].batch, last[1].batch);
  assert.notEqual(last[0].elementKey, last[1].elementKey);
  assert.equal(new Set(last.map((i) => i.elementKey)).size, 3);
  assert.equal(new Set(last.map((i) => i.batch)).size, 1);
  assert.deepEqual(
    last.map((i) => i.label),
    ['Dispatch zone', 'Priority zone', 'Night shift zone'],
  );
  if (shots) await page.screenshot({ path: path.join(shots, 'cross-page-draft.png') });
  await openProjectView(page, 'work');
  await click('Recorded workflows');
  await page.locator('#recorded-detail').getByRole('button', { name: 'Use workflow' }).waitFor();
  if (shots) await page.screenshot({ path: path.join(shots, 'recorded-workflows.png') });
}
