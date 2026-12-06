import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { accessibility } from './workbench-design.js';
import {
  openProjectView,
  deskClick,
  openDetails,
  closeDetails,
  chooseAssistant,
} from './conversation-steps.js';

export async function mixedSelectionJourney(page, state, shots, before = false, fixture) {
  const click = (name) => deskClick(page, name),
    frame = page.frameLocator('#application-frame');
  const root = path.join(state, 'Quote desk');
  const labels = [
    'Open quote',
    'Save quote',
    'Open invoice',
    'Save invoice',
    'Discount',
    'Tax',
    'Total',
    'Send quote',
  ];
  await fs.mkdir(root);
  await fs.writeFile(
    path.join(root, 'index.html'),
    [
      '<!doctype html><html lang="en"><head><title>Quote desk</title></head><body><main><h1>Quote desk</h1>',
      ...labels.map(
        (name, i) =>
          '<button id="key' + i + '" data-tracecode-feature="quotes.' + i + '">' + name + '</button>',
      ),
      ...Array.from({ length: 40 }, (_, i) => '<button>Option ' + (i + 1) + '</button>'),
      '<output></output></main><script src="app.js"></script></body></html>',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(root, 'app.js'),
    "document.querySelector('main').addEventListener('click',function activate(event){if(event.target.tagName==='BUTTON')document.querySelector('output').textContent=event.target.textContent;});",
  );
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  async function record(names) {
    await click('Record workflow');
    await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
    for (const name of names) await frame.getByRole('button', { name, exact: true }).click();
    await page.getByText(names.length + ' steps recorded', { exact: true }).waitFor();
    await click('Finish recording');
    await click('Use workflow');
    await page.locator('#task').waitFor();
  }
  const selections = () =>
    page.evaluate(async () => (await import('/studio/coding.js')).selectedItems());
  await record(labels.slice(0, 2));
  const wording = 'Compare the selected workflows and the controls in my request.';
  await page.locator('#task').fill(wording);
  await openProjectView(page, 'work');
  await record(labels.slice(2, 4));
  if (before) {
    assert.equal(
      (await selections()).length,
      1,
      'Expected the released preview route to replace the first workflow',
    );
    console.log(
      'Reproduced on the installed baseline: attaching a second workflow from Application leaves just one workflow.',
    );
    return;
  }
  assert.equal((await selections()).length, 2);
  await openProjectView(page, 'work');
  await click('Recorded workflows');
  await page.locator('#recorded-detail').getByRole('button', { name: 'Use workflow' }).click();
  assert.equal((await selections()).length, 2, 'Reusing the same saved workflow is idempotent');
  async function add(names) {
    await openProjectView(page, 'work');
    await click('Choose items');
    await page.locator('.pick-tray[data-ready="true"]').waitFor();
    for (const name of names) await frame.getByRole('button', { name, exact: true }).click();
    await click('Use ' + names.length + (names.length === 1 ? ' item' : ' items'));
  }
  await add(labels.slice(4, 7), 5);
  await add([labels[7]], 6);
  const chosen = await selections();
  assert.equal(chosen.length, 6);
  assert.equal(
    new Set(chosen.filter((i) => i.selection.kind === 'workflow').map((i) => i.selection.id)).size,
    2,
  );
  assert(chosen[2].batch && chosen[2].batch === chosen[3].batch && chosen[2].batch === chosen[4].batch);
  assert.equal(chosen[5].batch, undefined);
  assert.equal(await page.locator('#task').inputValue(), wording);
  assert.equal(await page.locator('#draft-attachments > li').count(), 4);
  assert.equal(await page.locator('#feedback').textContent(), '');
  await accessibility(page, 'Mixed-selection composer');
  if (shots) await page.screenshot({ path: path.join(shots, 'mixed-draft.png') });
  await click('Edit group');
  await frame.getByRole('button', { name: 'Tax', exact: true }).click();
  await click('Cancel selection');
  assert.deepEqual(await selections(), chosen);
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const handoff = await page.locator('#request-text').innerText();
  assert.match(handoff, /Selected items · 6/);
  assert.match(handoff, /Preview group 1[^\n]*3, 4, 5/);
  for (const label of labels) assert(handoff.includes(label), label + ' missing from handoff');
  assert.equal((handoff.match(/Workflow steps in recorded order/g) || []).length, 2);
  await click('Close preview');
  await closeDetails(page);
  await page.getByRole('button', { name: 'Review Preview group 1', exact: true }).click();
  await page.locator('#chosen-items').scrollIntoViewIfNeeded();
  assert.equal(await page.locator('#chosen-items [data-attachment-kind="workflow"]').count(), 2);
  assert.equal(await page.locator('#chosen-items [data-attachment-kind="group"]').count(), 1);
  await accessibility(page, 'Mixed-selection request details');
  if (shots) await page.screenshot({ path: path.join(shots, 'mixed-details.png') });
  await closeDetails(page);
  await chooseAssistant(page, 'codex');
  await click('Send');
  await page
    .locator('.chat-assistant .chat-prose')
    .getByText(/Received both workflows/)
    .waitFor({ timeout: 90000 });
  assert(
    fixture.seen.some((call) => call.kind === 'codex' && call.mixed),
    'Codex transport received all six named selections, their grouping, and both ordered workflows',
  );
  await page.locator('#task').fill(wording);
  await openDetails(page);
  await page.locator('#chosen-items').getByRole('button', { name: 'Remove Tax', exact: true }).click();
  assert.equal((await selections()).length, 5);
  await closeDetails(page);
  const dropGroup = page
    .locator('#draft-attachments')
    .getByRole('button', { name: /Remove preview group/i });
  await dropGroup.click();
  assert.equal((await selections()).length, 3);
  assert.equal((await selections()).filter((i) => i.selection.kind === 'workflow').length, 2);
  assert.equal(await page.locator('#task').inputValue(), wording);
  await add(
    Array.from({ length: 40 }, (_, i) => 'Option ' + (i + 1)),
    43,
  );
  const many = await selections();
  assert.equal(many.length, 43);
  assert.equal(new Set(many.slice(3).map((i) => i.batch)).size, 1);
  assert.equal(new Set(many.slice(3).map((i) => i.pickId)).size, 40);
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const large = await page.locator('#request-text').innerText();
  assert.match(large, /Selected items · 43/);
  assert.match(large, /43\. Option 40/);
}
