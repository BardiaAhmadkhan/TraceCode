import { openProjectView, deskClick, closeDetails } from './conversation-steps.js';
import assert from 'node:assert/strict';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessibility } from './workbench-design.js';

export async function intelligenceJourney(page, state, shots) {
  if (process.env.TRACECODE_INTELLIGENCE_JOURNEY === 'api') {
    const dir = path.join(state, 'Inventory API');
    await mkdir(dir);
    await writeFile(
      path.join(dir, 'svc.py'),
      'from fastapi import FastAPI\napp=FastAPI()\n@app.get("/inventory/{item}")\ndef inventory(item: str): return {"item":item}\n',
    );
    await page.getByRole('button', { name: 'Enter a path' }).click();
    await page.getByLabel('Project folder', { exact: true }).fill(dir);
    await page.getByRole('button', { name: 'Open folder', exact: true }).click();
    await page.getByRole('heading', { name: 'API endpoints' }).waitFor({ timeout: 240000 });
    await page.getByLabel('Find an endpoint').fill('inventory');
    assert.equal(await page.locator('.endpoint-list li').count(), 1);
    await accessibility(page, 'Live API directory');
    if (shots) await page.screenshot({ path: path.join(shots, 'api-endpoints.png') });
    await page.getByRole('button', { name: 'Work on endpoint', exact: true }).click();
    await page.locator('#task').fill('Explain how the inventory endpoint works.');
    await deskClick(page, 'Preview request');
    await page.locator('#request-preview').waitFor();
    const packet = await page.locator('#request-text').innerText();
    assert.match(packet, /Registered handler · svc\.py:3/);
    assert.match(packet, /Registered endpoint · GET \/inventory\/\{item\}/);
    assert.match(packet, /def inventory/);
    console.log('Native API directory, endpoint filtering and registered source handoff verified.');
    return;
  }
  const local = process.env.TRACECODE_INSPECT_FLET,
    root = local || path.join(state, 'Dispatch board');
  if (!local)
    await cp(fileURLToPath(new URL('./fixtures/dispatch-board', import.meta.url)), root, {
      recursive: true,
    });
  const click = (name) => deskClick(page, name);
  const frame = page.frameLocator('#application-frame');
  const open = async () => {
    await click('Enter a path');
    await page.getByLabel('Project folder', { exact: true }).fill(root);
    await click('Open folder');
  };
  async function controls() {
    const btn = page.getByRole('button', { name: 'Choose items', exact: true });
    await btn.waitFor({ timeout: 300000 });
    await frame.locator('flutter-view').waitFor({ state: 'attached', timeout: 120000 });
    await page.waitForFunction(() => !!document.querySelector('#application-frame'));
    await btn.click();
    await page.locator('.pick-tray[data-ready="true"]').waitFor({ timeout: 45000 });
    await click('Find by name');
    const until = Date.now() + 60000;
    while (!(await page.locator('#flet-results button').count()) && Date.now() < until) {
      if (
        (await page.locator('#flet-status').innerText()).includes('Refresh the controls') ||
        (await page.locator('#flet-status').innerText()).startsWith('This view has no')
      )
        await click('Refresh controls');
      await page.waitForTimeout(200);
    }
    assert.ok(
      await page.locator('#flet-results button').count(),
      'Interactive Python controls were mounted: ' + (await page.locator('#flet-status').innerText()),
    );
  }
  await open();
  await controls();
  if (local) {
    const rows = await page.locator('#flet-results button').evaluateAll((bs) =>
      bs.map((b) => ({
        label: b.getAttribute('aria-label'),
        source: b.querySelector('.control-location').textContent,
      })),
    );
    const total = rows.length;
    let expected, target;
    for (const row of rows) {
      if (rows.filter((r) => r.label === row.label).length !== 1) continue;
      const candidate = frame.getByRole('button', { name: row.label, exact: true });
      if ((await candidate.count()) === 1 && (await candidate.isVisible())) {
        expected = row;
        target = candidate;
        break;
      }
    }
    await page.locator('#flet-close').click();
    if (!target) {
      // A composed Flutter control can expose its descendant text as the accessible name.
      target = frame.locator('flt-semantics[role="button"]').first();
      if (!(await target.count())) target = frame.getByRole('button').first();
    }
    await target.waitFor({ timeout: 16000 });
    await click('Choose items');
    await page.locator('.pick-tray[data-ready="true"]').waitFor();
    const bounds = await target.boundingBox();
    assert.ok(bounds && bounds.width && bounds.height);
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await click('Use 1 item');
    await page.locator('#task').fill('Explain the control and its bound Python handler.');
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const packet = await page.locator('#request-text').innerText();
    if (expected) {
      const [file, line] = expected.source.split(' · L');
      assert.ok(packet.includes(file + ':' + line));
    }
    assert.match(packet, /Live control declaration · .+\.py:\d+/);
    assert.ok(await page.locator('#click-evidence').isHidden());
    assert.match(packet, /Bound \w+ handler/i);
    console.log(
      'Direct read-only preview selection verified among ' +
        total +
        ' live controls and a source-checked declaration and handler.',
    );
    return;
  }
  await page.locator('#flet-search').fill('Reserve parcel');
  assert.deepEqual(
    await page
      .locator('#flet-results button')
      .allTextContents()
      .then((v) => v.map((s) => s.includes('Reserve parcel'))),
    [true],
  );
  await accessibility(page, 'Python control inspector');
  if (shots) await page.screenshot({ path: path.join(shots, 'python-controls.png') });
  await page.locator('#flet-close').click();
  await click('Choose items');
  await page.locator('.pick-tray[data-ready="true"]').waitFor();
  const twins = frame.getByRole('button', { name: 'Repeat', exact: true });
  await twins.first().waitFor();
  assert.equal(await twins.count(), 2);
  async function pickCenter(target) {
    const box = await target.boundingBox();
    assert.ok(box);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
  await pickCenter(twins.nth(0));
  await page.getByRole('button', { name: 'Use 1 item', exact: true }).waitFor();
  await pickCenter(twins.nth(1));
  await page.getByRole('button', { name: 'Use 2 items', exact: true }).waitFor();
  await pickCenter(frame.getByText('Ready', { exact: true }));
  await click('Use 3 items');
  await page.locator('#task').fill('Explain these three controls.');
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const grouped = await page.locator('#request-text').innerText();
  for (const position of [
    '1. Repeat · dispatch_main.py:26:1',
    '2. Repeat · dispatch_main.py:27:1',
    '3. Text · dispatch_main.py:13:1',
  ])
    assert.ok(grouped.includes(position));
  if (shots) await page.screenshot({ path: path.join(shots, 'python-multiple.png') });
  await click('Close preview');
  await closeDetails(page);
  await openProjectView(page, 'work');
  await frame.getByText('Ready', { exact: true }).waitFor();
  console.log(
    'Direct multi-selection distinguished two identical button labels and one passive text control.',
  );
  await click('Review request');
  await click('Edit group');
  await click('Find by name');
  const named = page.locator('#flet-results');
  await named.getByRole('button', { name: 'Repeat', exact: true, pressed: true }).nth(1).waitFor();
  assert.equal(
    await named.getByRole('button', { name: 'Repeat', exact: true, pressed: true }).count(),
    2,
  );
  await named.getByRole('button', { name: 'Release parcel', exact: true }).click();
  await click('Use 4 items');
  await openProjectView(page, 'work');
  const reserve = frame.getByRole('button', { name: 'Reserve parcel', exact: true });
  await reserve.waitFor();
  await click('Review request');
  await click('Edit group');
  await page.locator('.pick-tray[data-ready="true"]').waitFor();
  await pickCenter(frame.getByRole('button', { name: 'Release parcel', exact: true }));
  await page.getByRole('button', { name: 'Use 3 items', exact: true }).waitFor();
  const box = await reserve.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await frame
    .locator('[data-tracecode-flet-selection]')
    .evaluate(
      (canvas) => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  await frame.locator('[data-tracecode-flet-selection]').waitFor({ state: 'attached' });
  if (shots) await page.screenshot({ path: path.join(shots, 'direct-python-selection.png') });
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await click('Use 4 items');
  await page.locator('#task').fill('Explain the Python control and its handler.');
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const binding = await page.locator('#request-text').innerText();
  assert.match(binding, /Live control declaration · dispatch_main\.py:24/);
  assert.match(binding, /Bound click handler · dispatch_main\.py:15/);
  await click('Close preview');
  await closeDetails(page);
  await openProjectView(page, 'work');
  const placeholder = frame.locator('flt-semantics-placeholder');
  if (await placeholder.count()) await placeholder.first().evaluate((e) => e.click());
  await frame.getByText('Ready', { exact: true }).waitFor();
  await click('Record workflow');
  await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
  await frame.getByRole('button', { name: 'Reserve parcel' }).click();
  await frame.getByText('Reserved 42', { exact: true }).waitFor();
  await frame.getByRole('button', { name: 'Release parcel' }).click();
  await frame.getByText('Released', { exact: true }).waitFor();
  await page.getByText('2 steps recorded', { exact: true }).waitFor();
  await click('Finish recording');
  await page.getByText('Recorded workflow', { exact: true }).waitFor();
  const reviewTable = page
    .locator('#workflow-list')
    .getByRole('table', { name: 'Recorded operations by system' });
  await reviewTable.waitFor();
  assert.deepEqual(await reviewTable.locator('tbody th button').allTextContents(), [
    'Click Reserve parcel',
    'Click Release parcel',
  ]);
  await click('Use workflow');
  await openProjectView(page, 'work');
  await click('Change folder');
  await click('Close project');
  await page.locator('#recent-project-list .recent-open').first().click();
  await page.locator('#open-workflows').waitFor({ timeout: 300000 });
  await click('Recorded workflows');
  await page.getByText('2 recorded steps', { exact: true }).waitFor();
  await page.locator('#recorded-detail').getByRole('button', { name: 'Systems', exact: true }).click();
  const saved = page
    .locator('#recorded-detail')
    .getByRole('table', { name: 'Recorded operations by system' });
  await saved.waitFor();
  const headers = await saved.getByRole('columnheader').allTextContents();
  const database = headers.indexOf('Database'),
    backend = headers.indexOf('Backend');
  assert.ok(database > 0 && backend > 0);
  const steps = saved.locator('tbody tr');
  assert.equal(await steps.count(), 2);
  assert.equal(
    await steps
      .nth(0)
      .locator('td')
      .nth(database - 1)
      .getAttribute('data-present'),
    'true',
  );
  assert.equal(
    await steps
      .nth(1)
      .locator('td')
      .nth(database - 1)
      .getAttribute('data-present'),
    'false',
  );
  assert.equal(
    await steps
      .nth(1)
      .locator('td')
      .nth(backend - 1)
      .getAttribute('data-present'),
    'true',
  );
  await steps.nth(1).locator('summary').click();
  assert.match(await steps.nth(1).innerText(), /dispatch_main\.py/);
  await accessibility(page, 'Saved workflow');
  if (shots) await page.screenshot({ path: path.join(shots, 'saved-workflow.png') });
  await page.locator('#recorded-detail').getByRole('button', { name: 'Use workflow' }).click();
  await page.locator('#task').fill('Explain the two actions and their database work.');
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const brief = await page.locator('#request-text').innerText();
  assert.match(brief, /SQLite execute · dispatch_main\.py:8/);
  assert.match(brief, /2\. Click Release parcel/);
  assert.match(brief, /reserve_parcel/);
  console.log(
    'Read-only selection, sync and async Python handlers, SQLite attribution, persisted steps and assistant request verified.',
  );
}
