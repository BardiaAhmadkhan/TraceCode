import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function comparisonLayout(page, state, shots) {
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  const root = path.join(state, 'Desktop canvas'),
    file = path.join(root, 'index.html');
  await mkdir(root);
  const html = (name) =>
    '<html lang="en"><head><title>Dispatch</title><style>*{box-sizing:border-box}body{margin:0;font:24px system-ui;color:#193746}.page{position:relative;min-width:1480px;height:3200px;background:#f4f1e9}header{display:flex;justify-content:space-between;padding:32px;border-bottom:1px solid}h1{margin:0;font-size:38px}footer{position:absolute;bottom:0;right:0;padding:32px} button{font:inherit}</style></head><body><div class="page"><header><h1>Dispatch schedule</h1><button id="first" onclick="this.dataset.checked=1">' +
    name +
    '</button></header><footer><button id="tail" onclick="this.dataset.checked=1">End of schedule</button></footer></div></body></html>';
  await writeFile(file, html('Original schedule'));
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await page
    .frameLocator('#application-frame')
    .getByRole('button', { name: 'Original schedule' })
    .waitFor();
  await click('Changes');
  await page.getByText('The next saved version will be available to run beside this one.').waitFor();
  await writeFile(file, html('Revised schedule'));
  await click('Application');
  await click('Changes');
  await page.getByLabel('Left version').selectOption('1');
  await page.getByLabel('Right version').selectOption('2');
  await click('Run side by side');
  async function frame(n) {
    const element = page.locator('iframe[title="Version ' + n + ' running project"]');
    await element.waitFor();
    return (await element.elementHandle()).contentFrame();
  }
  const a = await frame(1),
    b = await frame(2);
  await a.getByRole('button', { name: 'Original schedule' }).waitFor();
  await b.getByRole('button', { name: 'Revised schedule' }).waitFor();
  for (const f of [a, b])
    await f.waitForFunction(
      () =>
        innerWidth >= 1480 &&
        document.scrollingElement.scrollWidth <= document.documentElement.clientWidth + 1,
      undefined,
      { timeout: 14000 },
    );
  await a.evaluate(() => scrollTo(0, (document.scrollingElement.scrollHeight - innerHeight) * 0.6));
  await b.waitForFunction(
    () => Math.abs(scrollY / (document.scrollingElement.scrollHeight - innerHeight) - 0.6) < 0.02,
  );
  const leftPane = page.locator('.version-pane[data-side="left"]'),
    rightPane = page.locator('.version-pane[data-side="right"]');
  await rightPane.getByText('Active version', { exact: true }).waitFor();
  assert.equal(await page.locator('.version-pane .restore-side').count(), 1);
  assert.match(
    await page.getByLabel('Right version', { exact: true }).locator('option:checked').innerText(),
    /Active/,
  );
  await page.getByLabel('Preview scale').selectOption('page');
  for (const f of [a, b])
    await f.waitForFunction(() => Math.abs(document.scrollingElement.scrollHeight - innerHeight) < 3);
  async function clickVisible(side, guest, selector) {
    const pane = page.locator('[data-side="' + side + '"]'),
      bounds = await pane.locator('.fitted-viewport').boundingBox(),
      box = await pane.locator('iframe').boundingBox();
    const metrics = await guest.locator(selector).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return {
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        viewport: [innerWidth, innerHeight],
      };
    });
    const x = box.x + (box.width * metrics.right) / metrics.viewport[0],
      y = box.y + (box.height * metrics.bottom) / metrics.viewport[1];
    assert.ok(
      x <= bounds.x + bounds.width + 2 &&
        y <= bounds.y + bounds.height + 2 &&
        x > bounds.x &&
        y > bounds.y,
      'The control fits in ' + side + ' ' + JSON.stringify({ x, y, bounds }),
    );
    await page.mouse.click(
      x - (box.width * metrics.width) / metrics.viewport[0] / 2,
      y - (box.height * metrics.height) / metrics.viewport[1] / 2,
    );
    await guest.locator(selector + '[data-checked="1"]').waitFor();
  }
  for (const side of ['left', 'right']) await clickVisible(side, side === 'left' ? a : b, '#tail');
  if (shots) await page.screenshot({ path: path.join(shots, 'whole-page-comparison.png') });
  await page.getByLabel('Comparison layout').selectOption('right');
  await page.getByLabel('Preview scale').selectOption('width');
  assert.ok(await page.locator('[data-side="left"]').isHidden());
  await b
    .locator('#first')
    .evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
  await clickVisible('right', b, '#first');
  await writeFile(file, html('A later working draft'));
  const historical = page.getByRole('combobox', { name: 'Version to restore', exact: true });
  await historical.waitFor();
  assert.equal(await page.locator('.version-pane .restore-side').count(), 0);
  assert.equal(await page.locator('.version-working-state').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Restore…', exact: true }).isDisabled(), true);
  await historical.selectOption('1');
  await click('Restore…');
  const review = page.getByRole('dialog', { name: 'Restore version 1', exact: true });
  await review.getByText(/Your current working files are saved/).waitFor();
  await review.getByRole('button', { name: 'Cancel' }).click();
  await writeFile(file, html('Original schedule'));
  await leftPane.getByText('Active version', { exact: true }).waitFor({ state: 'attached' });
  await rightPane.getByRole('button', { name: 'Restore version 2' }).waitFor();
  assert.equal(await page.locator('.version-pane .restore-side').count(), 1);
  assert.equal(
    await b.locator('#first').getAttribute('data-checked'),
    '1',
    'Changing the working version preserves the live preview.',
  );
  await click('Stop comparison');
  console.log(
    'Both edges of a 1480 by 3200 desktop page fit in both panes. Linked scrolling, whole-page overview and full-width interaction passed.',
  );
}
