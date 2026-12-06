import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { accessibility } from './workbench-design.js';

export async function reviewPagesJourney(page, state, shots, before) {
  const root = path.join(state, 'Dispatch planning'),
    write = (file, text) => writeFile(path.join(root, file), text);
  const revisedTask = 'Make the collection plan easier to read and print.';
  await mkdir(path.join(root, 'assets'), { recursive: true });
  const html = (label) =>
    [
      '<!doctype html><html lang="en"><meta charset="utf-8"><title>Dispatch planning</title>',
      '<link rel="stylesheet" href="assets/print.css"><main><h1>Collection plan</h1>',
      '<p>Review the pickup window and print a copy for the service counter.</p>',
      '<button id="check">Check pickup window</button>',
      '<button id="print">' + label + '</button><output aria-live="polite"></output>',
      '</main><script src="actions.js"></script></html>',
    ].join('\n');
  await write('index.html', html('Print plan'));
  await write(
    'actions.js',
    [
      'function formatWindow(value) { return value.trim(); }',
      'function printPlan() { document.querySelector("output").textContent = formatWindow("Plan ready."); }',
      'function checkWindow() { document.querySelector("output").textContent = formatWindow("Pickup confirmed."); }',
      'document.querySelector("#print").addEventListener("click", printPlan);',
      'document.querySelector("#check").addEventListener("click", checkWindow);',
    ].join('\n'),
  );
  await write(
    'assets/print.css',
    'body {font:18px system-ui; margin:48px; color:#243943} button {padding:8px 14px}',
  );
  await write('old-instructions.txt', 'Prior counter hours.\n');
  const snapshot = await snapshotProject(root);
  const versions = new ProjectVersions({ snapshot }, state, '');
  const finish = (id, summary) =>
    versions.work('finish', {
      id,
      phase: 'reported',
      report: { summary, checks: ['The print layout keeps the pickup window and address together.'] },
    });
  try {
    for (const [i, task] of [
      'Explain how to choose a pickup window.',
      'Find the service counter address.',
      'Check the print instructions.',
      'Explain the delivery status.',
    ].entries()) {
      await versions.work('begin', { id: 'query' + i, task, provider: 'codex' });
      await finish('query' + i, 'Reviewed the project instructions.');
    }
    await versions.work('begin', {
      id: 'first',
      task: 'Include the service counter address in the collection notes.',
      provider: 'codex',
    });
    await write('counter.txt', 'Collection desk, 14 Station Lane.\n');
    await finish('first', 'Added the service counter address.');
    await versions.work('begin', { id: 'revised', task: revisedTask, provider: 'codex' });
    await write('index.html', html('Print or save this plan'));
    await write(
      'assets/print.css',
      'body {font:18px system-ui; margin:48px; color:#243943} button {padding:8px 14px}\n@media print {button {display:none}}',
    );
    await write('pickup.txt', 'Use the main entrance for collections.\n');
    await unlink(path.join(root, 'old-instructions.txt'));
    await finish(
      'revised',
      [
        'The **collection plan** now puts the pickup details first and keeps the printed copy on one page.',
        'The updated [print layout](<C:/Users/Example/AppData/Local/Temp/tracecode-sessions-1234567890ab/63a1c145-3a9f-4e19-9733-24825104ae19/client/assets/print.css:2>) applies when printing. The [plan](index.html:5) includes the new button label.',
        'The service counter address remains visible. The old instructions have been removed.',
        '- Confirm the pickup window.\n- Check the print preview.',
      ].join('\n\n'),
    );
  } finally {
    await versions.close();
    await snapshot.close();
  }
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  const capture = async (name, locator = page) => {
    if (shots) await locator.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  };
  await page.setViewportSize({ width: 1440, height: 920 });
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const frame = page.frameLocator('#application-frame'),
    evidence = page.locator('#click-evidence');
  await frame.getByRole('button', { name: 'Check pickup window' }).click();
  await evidence.getByRole('heading', { name: /Check pickup window/ }).waitFor();
  await frame.getByRole('button', { name: 'Print or save this plan' }).click();
  await evidence.getByRole('heading', { name: /Print or save this plan/ }).waitFor();
  await evidence.locator('.stage-list button[data-span]').first().waitFor();
  await evidence.locator('#captured-interaction').waitFor();
  await capture('evidence', evidence);
  if (!before) {
    await accessibility(page, 'Interaction evidence');
    assert.match(
      await evidence.locator('#captured-interaction').locator('option:checked').innerText(),
      /Print or save this plan/,
    );
    const first = evidence.locator('.stage-list button[data-span]').first();
    await first.click();
    await evidence.getByRole('button', { name: 'Close evidence' }).click();
    await page.locator('#evidence-jump').click();
    await evidence.getByRole('heading', { name: /Print or save this plan/ }).waitFor();
  }
  if (!before) {
    await click('Record workflow');
    await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
    await frame.getByRole('button', { name: 'Check pickup window' }).click();
    await frame.getByRole('button', { name: 'Print or save this plan' }).click();
    await page.getByText('2 steps recorded', { exact: true }).waitFor();
    await click('Finish recording');
    await click('Close review');
    await click('Change folder');
    await click('Close project');
    await page.locator('#close-project').waitFor({ state: 'hidden' });
    if (!(await page.getByLabel('Project folder', { exact: true }).isVisible()))
      await click('Enter a path');
    await page.getByLabel('Project folder', { exact: true }).fill(root);
    await click('Open folder');
    await frame.getByRole('button', { name: 'Print or save this plan' }).click();
    await evidence.getByRole('heading', { name: /Print or save this plan/ }).waitFor();
    await frame.getByRole('button', { name: 'Check pickup window' }).click();
    await evidence.getByRole('heading', { name: /Check pickup window/ }).waitFor();
    await click('Recorded workflows');
    const library = page.getByRole('dialog', { name: 'Recorded workflows' });
    const step = library.getByRole('button', { name: /Inspect step 2/ });
    await step.click();
    await evidence.getByRole('heading', { name: /Print or save this plan/ }).waitFor();
    assert.match(
      await evidence.locator('#captured-interaction').locator('option:checked').innerText(),
      /Selected · .*Print or save/,
    );
    await evidence.getByRole('button', { name: 'Back to workflow' }).press('Enter');
    await page.waitForFunction(
      () =>
        document.activeElement?.matches('#recorded-detail .step-open') &&
        document.activeElement.getAttribute('aria-label').startsWith('Inspect step 2'),
    );
    await page.keyboard.press('Escape');
  }
  await click('Changes');
  await page.getByRole('heading', { name: revisedTask, exact: true }).waitFor();
  await page.locator('.version-file').filter({ hasText: 'pickup.txt' }).waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await capture('changes');
  if (before) return;
  const summary = page.locator('.version-report'),
    files = page.locator('.version-diff');
  assert.equal(await summary.locator('strong').first().innerText(), 'collection plan');
  assert.doesNotMatch(await summary.textContent(), /tracecode-sessions|\*\*collection/);
  await accessibility(page, 'Version history');
  const full = summary.getByText('Read full report', { exact: true });
  await full.click();
  await summary.getByText('Check the print preview.', { exact: true }).waitFor();
  await summary.getByRole('button', { name: 'print layout', exact: true }).click();
  await files.getByRole('heading', { name: 'assets/print.css', exact: true }).waitFor();
  await files.getByRole('button', { name: 'Back to changed files' }).click();
  assert.match(await page.locator(':focus').innerText(), /print\.css/);
  assert.equal(
    await files
      .locator('.change-key')
      .innerText()
      .then((t) => /1 added/i.test(t) && /2 edited/i.test(t) && /1 removed/i.test(t)),
    true,
  );
  const search = page.getByRole('searchbox', { name: 'Find a request' });
  await search.fill('service counter address');
  assert.equal(await page.locator('.version-entry:visible').count(), 2);
  await search.fill('no result in this project');
  await page.getByText('No matching requests.').waitFor();
  await search.fill('');
  const original = page.locator('.version-entry').filter({ hasText: 'Original project' });
  await original.click();
  const right = page.getByLabel('Right version', { exact: true });
  await right.selectOption('3');
  await page.locator('.version-request h3').getByText('Original project', { exact: true }).waitFor();
  await page.locator('.version-entry').filter({ hasText: revisedTask }).click();
  await page.locator('.version-entry').filter({ hasText: 'Original project' }).click();
  await click('Application');
  await click('Changes');
  await page.locator('.version-request h3').getByText('Original project', { exact: true }).waitFor();
  await page.locator('.version-entry').filter({ hasText: revisedTask }).click();
  await click('Mark reviewed');
  await page.getByRole('button', { name: 'Reviewed', exact: true }).waitFor();
  await page.setViewportSize({ width: 1040, height: 700 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await capture('changes-compact');
  console.log(
    'Verified saved workflow return, archived interaction selection, report links, version navigation, file counts, review status and desktop layout.',
  );
}
