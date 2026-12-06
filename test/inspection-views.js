import assert from 'node:assert/strict';
import path from 'node:path';
import { accessibility } from './workbench-design.js';

export async function inspectWarehouse(page, shots, baseline = false) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  async function shot(name, selector) {
    if (shots)
      await page.locator(selector).screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  }
  for (const [name, width, height] of [
    ['wide', 1440, 960],
    ['narrow', 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await button('Database').click();
    await button('parcels, 4 columns').click();
    await page.locator('.schema-inspector').getByRole('heading', { name: 'parcels' }).waitFor();
    if (baseline) await page.getByRole('cell', { name: '101', exact: true }).waitFor();
    else {
      await page.getByRole('tab', { name: 'Structure' }).click();
      await page.getByRole('cell', { name: 'Primary', exact: true }).waitFor();
      assert.match(await page.locator('.schema-inspector').innerText(), /Referenced by[\s\S]*scans/);
    }
    await shot('relation-' + name, '.schema-inspector');
    if (!baseline) {
      await accessibility(page, 'Relation structure ' + name);
      await page.getByRole('tab', { name: 'Structure' }).press('ArrowRight');
      await page.getByRole('cell', { name: '101', exact: true }).waitFor();
      await shot('rows-' + name, '.schema-inspector');
      await page.getByRole('tab', { name: 'Sample rows' }).press('Home');
    }
    if (baseline) {
      await button('Runtime plan').click();
    } else {
      await page.locator('#run-state').click();
      await page.getByRole('dialog', { name: 'Run details' }).waitFor();
    }
    await shot('runtime-' + name, baseline ? '#plan' : '#run-details');
    if (!baseline) {
      await accessibility(page, 'Run details ' + name);
      await page.getByLabel('SQL engine').selectOption('postgres');
      await button('Open with PostgreSQL').waitFor();
      await page.getByLabel('SQL engine').selectOption('sqlite');
      await button('View database').waitFor();
      await page.locator('#plan').getByRole('button', { name: 'schema.sql' }).click();
    } else await button('Source files').click();
    if (!baseline) {
      await page.locator('#files').getByRole('heading', { name: 'schema.sql' }).waitFor();
      assert.ok(
        await page.getByRole('treeitem', { name: 'schema.sql', exact: true }).isVisible(),
        'A sole file opens in the project tree',
      );
      await page.getByRole('button', { name: 'Select line 5', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.source-number[aria-current]')?.dataset.line === '5',
      );
      await accessibility(page, 'Captured source ' + name);
      assert.ok(
        await page.locator('#files').evaluate((e) => {
          const b = e.getBoundingClientRect(),
            action = e.querySelector('.library-attach').getBoundingClientRect();
          return action.right <= b.right + 1 && action.left >= b.left - 1;
        }),
        'Source action fits its pane',
      );
    }
    await shot('source-' + name, '#files');
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'Inspection page fits ' + name,
    );
  }
  await page.setViewportSize({ width: 1280, height: 880 });
  await button('Database').click();
  await button('parcels, 4 columns').click();
  if (!baseline) await page.getByRole('tab', { name: 'Structure' }).click();
}
