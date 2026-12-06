import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { deskClick } from './conversation-steps.js';
import { accessibility } from './workbench-design.js';

export async function recordingLibraryJourney(page, state, shots, before) {
  const names = [
    'Open replacement options',
    'Check whether the original delivery can still be collected at the service counter',
    'Choose a pickup window',
    'Review the address',
    'Confirm the carrier',
    'Save pickup instructions',
    'Print the dispatch plan',
    'Check service status',
  ];
  const root = path.join(state, 'Dispatch planning'),
    frame = page.frameLocator('#application-frame'),
    click = (name) => deskClick(page, name);
  await fs.mkdir(root);
  await fs.writeFile(
    path.join(root, 'index.html'),
    [
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dispatch planning</title></head><body><main><h1>Dispatch planning</h1>',
      ...names.map((s, i) => '<button data-index="' + i + '">' + s + '</button>'),
      '<output></output></main><script src="dispatch.js"></script></body></html>',
    ].join('\n'),
  );
  await fs.writeFile(path.join(root, 'status.json'), '{"ready":true}');
  await fs.writeFile(
    path.join(root, 'dispatch.js'),
    [
      'function check(value) { return value + 1; }',
      'function choose(event) { const index=Number(event.target.dataset.index); if(!Number.isInteger(index)) return; let total=0; for(let i=0;i<(index+1)*3;i++) total=check(total); document.querySelector("output").textContent=String(total); if(index===7) fetch("/status.json").then(r=>r.json()); }',
      'document.querySelector("main").addEventListener("click",choose);',
    ].join('\n'),
  );
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const library = page.getByRole('dialog', { name: 'Recorded workflows' }),
    detail = library.locator('#recorded-detail');
  const opener = page.locator('#open-workflows');
  async function record(indices) {
    await click('Record workflow');
    await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
    for (const i of indices) await frame.getByRole('button', { name: names[i], exact: true }).click();
    await page.getByText(indices.length + ' steps recorded', { exact: true }).waitFor();
    await click('Finish recording');
    await page.getByText('Recorded workflow', { exact: true }).waitFor();
    await click('Close review');
  }
  async function open() {
    await opener.click();
    await detail.getByRole('button', { name: 'Use workflow', exact: true }).waitFor();
  }
  await record([0, 1, 2, 3, 4, 5, 6]);
  await open();
  if (shots) await page.screenshot({ path: path.join(shots, 'review-single.png') });
  if (!before) {
    assert(await library.locator('#recorded-library').isHidden());
    assert.equal(await detail.locator('.recording-steps > li').count(), 7);
    assert.equal(await detail.getByRole('heading', { name: names[6], exact: true }).count(), 1);
    assert.equal(await detail.getByRole('button', { name: 'Systems', exact: true }).count(), 0);
    assert.equal(await detail.locator('.step-meter i').count(), 7);
    const last = detail.locator('.recording-step').last();
    await last.locator('summary').click();
    assert.match(await last.locator('.step-files[open]').innerText(), /dispatch\.js/);
    await last.locator('summary').click();
    await accessibility(page, 'Recorded workflow detail');
    await page.setViewportSize({ width: 1040, height: 650 });
    await last.getByRole('button').scrollIntoViewIfNeeded();
    const body = await detail.locator('.recording-body').boundingBox(),
      foot = await detail.locator('footer').boundingBox(),
      lastBox = await last.getByRole('button').boundingBox();
    assert(
      lastBox.y + lastBox.height <= foot.y + 1 && body.y + body.height <= foot.y + 1,
      'Footer must leave the final step visible',
    );
    await page.setViewportSize({ width: 1280, height: 880 });
  }
  await library.getByRole('button', { name: 'Close', exact: true }).click();
  for (const pair of [
    [0, 2],
    [3, 1],
    [1, 4],
    [2, 5],
    [3, 7],
  ])
    await record(pair);
  await open();
  if (before) {
    if (shots) await page.screenshot({ path: path.join(shots, 'review-library.png') });
    await page.keyboard.press('Escape');
    return;
  }
  const rows = library.locator('#recorded-list [data-recording]');
  assert.equal(await rows.count(), 6);
  const search = library.getByRole('searchbox', { name: 'Filter recordings' });
  await search.fill('service status');
  const visible = library.locator('#recorded-list li:visible button');
  assert.equal(await visible.count(), 1);
  await visible.click();
  await detail.getByRole('button', { name: 'Systems', exact: true }).click();
  const map = detail.getByRole('table', { name: 'Recorded operations by system' });
  await map.waitFor();
  assert.equal(await map.locator('tbody tr').count(), 2);
  await map.getByRole('columnheader', { name: 'Requests' }).waitFor();
  await search.fill('no recording matches');
  await library.getByText('No matching recordings.').waitFor();
  await search.fill('');
  if (shots) await page.screenshot({ path: path.join(shots, 'review-systems.png') });
  await detail.getByRole('button', { name: 'Steps', exact: true }).click();
  const active = rows.and(library.locator('[aria-pressed=true]'));
  await active.focus();
  await page.keyboard.press('End');
  await detail.getByRole('heading', { name: names[6], exact: true }).waitFor();
  if (shots) await page.screenshot({ path: path.join(shots, 'review-library.png') });
  await accessibility(page, 'Recorded workflow library');
  await detail.getByRole('button', { name: 'Remove from list' }).click();
  await detail.getByRole('button', { name: 'Keep recording' }).click();
  assert.equal(await rows.count(), 6);
  await page.keyboard.press('Escape');
  assert(await opener.evaluate((e) => document.activeElement === e));
  await open();
  await detail.getByRole('heading', { name: names[6], exact: true }).waitFor();
  await detail.getByRole('button', { name: 'Remove from list' }).click();
  await detail.getByRole('button', { name: 'Remove recording', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('#recorded-list [data-recording]').length === 5,
  );
  const step = detail.locator('.step-open').first();
  await step.press('Enter');
  await library.waitFor({ state: 'hidden' });
  await page.locator('#click-evidence:not([hidden])').waitFor();
  console.log(
    'Verified recorded workflow timeline, measured activity, files, library filtering, keyboard navigation, system view, removal and inspection.',
  );
}
