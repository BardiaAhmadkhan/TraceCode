import { deskClick } from './conversation-steps.js';
import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function engineJourney(page, state, shots) {
  const root = path.join(state, 'Order ledger');
  await cp(fileURLToPath(new URL('./fixtures/otlp-service', import.meta.url)), root, {
    recursive: true,
  });
  const click = (name) => deskClick(page, name);
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const frame = page.frameLocator('#application-frame'),
    reserve = frame.getByRole('button', { name: 'Reserve', exact: true });
  await reserve.waitFor({ timeout: 240000 });
  if (process.env.TRACECODE_ENGINE_EVIDENCE === 'timing') {
    const quote = frame.getByRole('button', { name: 'Get quote', exact: true });
    for (let i = 1; i <= 9; i++) {
      await quote.click();
      await frame.getByText(i + ' quotes', { exact: true }).waitFor();
    }
    await frame.getByLabel('Run calls sequentially').check();
    await click('Record workflow');
    await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
    await quote.click();
    await frame.getByText('10 quotes', { exact: true }).waitFor();
    const line = await frame.locator('#quoted').getAttribute('data-line');
    await page.getByText('1 step recorded', { exact: true }).waitFor();
    await click('Finish recording');
    await click('Use workflow');
    await page.locator('#task').fill('Why did checkout get slower?');
    await click('Preview request');
    const preview = page.locator('#request-text');
    await preview.waitFor();
    const output = await preview.innerText();
    assert.match(output, /Less overlap in Coordinate quote/);
    assert.match(output, /9 of 9 matched runs/);
    assert.match(output, /Timing replay/);
    assert.match(output, /def quote\(traceparent, sequential\)/);
    await click('Close preview');
    const panel = page
      .locator('#brief-evidence .suggested-files')
      .filter({ has: page.getByRole('heading', { name: 'Timing evidence' }) });
    await panel.getByText('Coordinate quote', { exact: true }).waitFor();
    if (shots) await panel.screenshot({ path: path.join(shots, 'checkout-timing.png') });
    await panel.getByRole('button', { name: 'quote.py · L' + line, exact: true }).click();
    await page.waitForFunction(
      (n) => document.querySelector('.source-number[aria-current]')?.dataset.line === n,
      line,
    );
    console.log(
      'Native timing verification: nine parallel checkouts, one sequential checkout, both recorded call timings and the verified Python coordinator in the assistant request. Clicking the finding opened quote.py line ' +
        line +
        '.',
    );
    return;
  }
  await click('Record workflow');
  await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
  await reserve.click();
  await frame.getByText('Query checked', { exact: true }).waitFor();
  await page.getByText('1 step recorded', { exact: true }).waitFor();
  await frame.getByRole('button', { name: 'Dispatch order', exact: true }).click();
  await frame.getByText('Worker finished', { exact: true }).waitFor();
  await page.getByText('2 steps recorded', { exact: true }).waitFor();
  await click('Finish recording');
  await page.getByText('Recorded workflow', { exact: true }).waitFor();
  await click('Use workflow');
  await page.locator('#task').fill('Diagnose the failing order ledger query.');
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const text = await page.locator('#request-text').innerText();
  assert.match(text, /Focus · Investigate a problem/);
  assert.match(text, /Workflow steps in recorded order/);
  assert.match(text, /Read pending orders · backend\/ledger\.sql:2/);
  assert.match(text, /2 \| SELECT count\(\*\) FROM pending_orders/);
  assert.match(text, /allocation-worker \/ Allocate stock · linked to Publish reservation/);
  assert.match(
    text,
    /Worker failure · Write allocation · reported source · backend\/allocation\.sql:2/,
  );
  assert.match(text, /2 \| INSERT INTO reserved_stock DEFAULT VALUES/);
  assert.match(text, /2 of 2 verified failure sites/);
  if (shots)
    await page
      .locator('#request-preview')
      .screenshot({ path: path.join(shots, 'backend-workflow.png') });
  await click('Close preview');
  const background = page
    .locator('#brief-evidence details')
    .filter({ has: page.locator('summary', { hasText: 'Background work' }) });
  await background.locator('summary').click();
  const source = background.getByRole('button', { name: 'backend/allocation.sql · L2', exact: true });
  await source.waitFor();
  if (shots) await background.screenshot({ path: path.join(shots, 'background-work.png') });
  await source.click();
  await page.waitForFunction(
    () => document.querySelector('.source-number[aria-current]')?.dataset.line === '2',
  );
  assert.match(await page.locator('#files').innerText(), /INSERT INTO reserved_stock DEFAULT VALUES/);
  console.log(
    'Packaged desktop recorded two browser actions. The actual assistant request includes the directly observed and background-worker SQL failures with verified lines and separate evidence. The worker source link opened its SQL statement on line 2.',
  );
}
