import { openProjectView, deskClick, openDetails } from './conversation-steps.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { accessibility } from './workbench-design.js';
export async function workflowJourney(page, state, shots) {
  const click = (name) => deskClick(page, name);
  const frame = page.frameLocator('#application-frame');
  const root = path.join(state, 'Request intake');
  await mkdir(root);
  await writeFile(
    path.join(root, 'index.html'),
    '<html lang="en"><head><meta http-equiv="Content-Security-Policy" content="connect-src &apos;none&apos;"><title>Intake</title></head><body><a href="confirm.html">Open request</a></body></html>',
  );
  await writeFile(
    path.join(root, 'confirm.html'),
    '<html lang="en"><head><meta http-equiv="Content-Security-Policy" content="connect-src &apos;none&apos;"><title>Confirmation</title></head><body><form aria-label="Request"><label>Private note<input id="note"></label><button>Confirm request</button></form><output></output><script src="intake.js"></script></body></html>',
  );
  await writeFile(
    path.join(root, 'intake.js'),
    "document.querySelector('input').addEventListener('input',function editNote(){});\ndocument.querySelector('form').addEventListener('submit',function confirmRequest(e){e.preventDefault();document.querySelector('output').textContent='Confirmed';});",
  );
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await frame.getByRole('link', { name: 'Open request' }).click();
  await click('Close evidence');
  assert.ok(await page.locator('#click-evidence').isHidden());
  await frame.getByRole('button', { name: 'Confirm request' }).click();
  await frame.getByText('Confirmed').waitFor();
  await page.waitForTimeout(1300);
  assert.ok(await page.locator('#click-evidence').isHidden());
  await click('View evidence');
  await page.locator('#evidence-close').waitFor();
  await page.locator('#evidence-close').press('Escape');
  await page.locator('#click-evidence').waitFor({ state: 'hidden' });
  await frame.locator('body').evaluate(() => history.back());
  await frame.getByRole('link', { name: 'Open request' }).waitFor();
  await click('Record workflow');
  await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
  await frame.getByRole('link', { name: 'Open request' }).click();
  await page.locator('[data-tab="files"]').click();
  await openProjectView(page, 'work');
  await page.getByText('Recording workflow', { exact: true }).waitFor();
  await frame.getByLabel('Private note').pressSequentially('Hold my place');
  await frame.getByRole('button', { name: 'Confirm request' }).click();
  await frame.getByText('Confirmed').waitFor();
  await page.getByText('3 steps recorded', { exact: true }).waitFor();
  await click('Finish recording');
  await page.getByText('Recorded workflow', { exact: true }).waitFor();
  const steps = await page.locator('#workflow-steps li button').allTextContents();
  assert.deepEqual(steps, ['Click Open request', 'Edit Private note', 'Click Confirm request']);
  if (shots) await page.screenshot({ path: path.join(shots, 'workflow-review.png') });
  await accessibility(page, 'Workflow step review');
  await page.locator('#workflow-steps').getByRole('button', { name: 'Edit Private note' }).click();
  await page.locator('#click-evidence').getByRole('heading', { name: 'Edit Private note' }).waitFor();
  await click('Close evidence');
  await click('Use workflow');
  await page.locator('#task').fill('Explain how this workflow runs, step by step.');
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const packet = await page.locator('#request-text').innerText();
  assert.match(packet, /Workflow steps in recorded order/);
  assert.match(packet, /3\. Click Confirm request/);
  assert.match(packet, /intake\.js:2/);
  assert.doesNotMatch(packet, /Hold my place/);
  await click('Close preview');
  await click('Choose more in preview');
  await frame.getByRole('button', { name: 'Confirm request' }).click();
  await click('Use 1 item');
  await openDetails(page);
  await page.locator('#chosen-items li').nth(1).waitFor();
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  assert.match(await page.locator('#request-text').innerText(), /Workflow steps in recorded order/);
  await click('Close preview');
  await openProjectView(page, 'work');
  await click('Record workflow');
  await click('Cancel recording');
  assert.ok(await page.locator('#draft-recording').isHidden());
  if (process.env.TRACECODE_WORKFLOW_ENGINE === '1') {
    await click('Change folder');
    await page.getByRole('button', { name: /Parcel counter/ }).click();
    const reserve = frame.getByRole('button', { name: 'Reserve parcel' });
    await reserve.waitFor({ timeout: 240000 });
    await click('Record workflow');
    await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
    await reserve.click();
    await frame.getByText('Parcel 001 reserved').waitFor();
    await reserve.click();
    await frame.getByText('Parcel 002 reserved').waitFor();
    await page.getByText('2 steps recorded', { exact: true }).waitFor();
    await click('Finish recording');
    const baseline = process.env.TRACECODE_WORKFLOW_BASELINE === '1';
    await page.getByText('Recorded workflow', { exact: true }).waitFor();
    if (!baseline) {
      const matrix = page.getByRole('table', { name: 'Recorded operations by system' });
      await matrix.getByRole('columnheader', { name: 'Database' }).waitFor();
      assert.ok(await matrix.getByRole('columnheader', { name: 'Backend' }).isVisible());
      assert.equal(await matrix.locator('tbody tr').count(), 2);
      const counts = await matrix
        .locator('tbody tr')
        .first()
        .locator('.workflow-reading > span:first-child')
        .allTextContents();
      assert.ok(counts.length >= 2);
      assert.equal(
        counts.map(Number).reduce((a, b) => a + b, 0),
        7,
      );
      await accessibility(page, 'Workflow system map');
    }
    if (shots) await page.screenshot({ path: path.join(shots, 'workflow-systems.png') });
    if (!baseline) {
      await page
        .getByRole('table', { name: 'Recorded operations by system' })
        .getByRole('button')
        .first()
        .click();
      const inspector = page.locator('#click-evidence');
      const timings = inspector.getByRole('navigation', { name: 'Recorded operation timings' });
      await timings.getByRole('button', { name: /Database/ }).waitFor();
      const database = timings.getByRole('button', { name: /Database/ });
      const operation = await database.getAttribute('data-operation');
      await database.click();
      await page.waitForFunction(
        (id) =>
          document.activeElement.closest('[data-operation-detail]')?.dataset.operationDetail === id,
        operation,
      );
      const source = inspector.locator('.stage-list button[data-span]:focus');
      if (await source.count()) assert.equal(await source.getAttribute('aria-expanded'), 'true');
      if (shots) {
        await inspector.screenshot({ path: path.join(shots, 'cross-service-timing.png') });
        await inspector.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
        await inspector.screenshot({ path: path.join(shots, 'cross-service-overview.png') });
      }
      await click('Close evidence');
    }
    await click('Use workflow');
    await page.locator('#task').fill('Explain the backend and database code for both reservations.');
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const brief = await page.locator('#request-text').innerText();
    assert.match(brief, /2\. Click Reserve parcel/);
    assert.match(brief, /server\.ts:/);
    assert.match(brief, /client\.ts:/);
    assert.match(brief, /database/);
    await click('Close preview');
    if (!baseline) {
      await openProjectView(page, 'work');
      await page
        .locator('#work')
        .getByRole('button', { name: 'Recorded workflows', exact: true })
        .click();
      const library = page.getByRole('dialog', { name: 'Recorded workflows' });
      await library.getByRole('button', { name: 'Systems', exact: true }).click();
      const table = library.getByRole('table', { name: 'Recorded operations by system' });
      await table.getByRole('columnheader', { name: 'Database' }).waitFor();
      await table.locator('.workflow-file-key summary').first().click();
      assert.match(await table.locator('.workflow-file-key[open]').innerText(), /\.ts/);
      await accessibility(page, 'Saved workflow system map');
      if (shots) await library.screenshot({ path: path.join(shots, 'saved-workflow.png') });
      await page.keyboard.press('Escape');
      const opener = page
        .locator('#work')
        .getByRole('button', { name: 'Recorded workflows', exact: true });
      assert.ok(await opener.evaluate((b) => b === document.activeElement));
      await opener.press('Enter');
      await library.getByRole('button', { name: 'Systems', exact: true }).click();
      await table.getByRole('button').first().press('Enter');
      await library.waitFor({ state: 'hidden' });
      await page
        .locator('#click-evidence')
        .getByRole('navigation', { name: 'Recorded operation timings' })
        .waitFor();
      assert.ok(await page.evaluate(() => !!document.activeElement?.closest('#click-evidence')));
    }
  }
  console.log(
    'Verified close, keyboard dismissal, reopen, navigation, private field editing, ordered workflow source and assistant handoff.',
  );
}
