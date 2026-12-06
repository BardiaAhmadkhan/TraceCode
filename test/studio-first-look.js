import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { accessibility } from './workbench-design.js';

export async function firstLookJourney(page, state, shots, before) {
  const root = path.join(state, 'Harbour guide');
  await mkdir(root);
  const menu = [
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>Harbour guide</title>',
    '<main id="home"><h1>Harbour guide</h1><p>Ferry routes and harbour services.</p>',
    '<label>Find a berth <input list="berths"></label><datalist id="berths">',
    ...Array.from({ length: 127 }, (_, i) => '  <option value="Berth ' + (i + 1) + '"></option>'),
    '</datalist>',
    '<nav aria-label="Harbour links">',
    '  <a href="#home">Route map</a>',
    '  <a href="#hours">Opening hours</a>',
  ];
  const recordedLine = menu.length + 1;
  await writeFile(
    path.join(root, 'index.html'),
    [
      ...menu,
      '  <a class="navigation-action" href="#home" aria-label="Back to home">Back to home</a>',
      '</nav>',
      '<section id="hours">',
      '  <h2>Terminal hours</h2>',
      '  <dl>',
      ...['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(
        (day) => '    <dt>' + day + '</dt><dd>06:00–22:00</dd>',
      ),
      '  </dl>',
      '</section>',
      '</main></html>',
    ].join('\n'),
  );
  const choose = (name) => page.getByRole('button', { name, exact: true }).click();
  const shot = async (name, area = page) => {
    if (shots)
      await area.screenshot({
        path: path.join(shots, name + '.png'),
        scale: 'css',
        animations: 'disabled',
      });
  };
  const overflow = async () =>
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      ),
    );
  const openPath = () => page.getByLabel('Project folder', { exact: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('heading', { name: 'Open a project.' }).waitFor();
  await page.locator('#welcome:not([inert]):not([aria-busy])').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await shot('welcome');
  if (!before) {
    const sample = page.locator('.orbit-example');
    await sample.getByRole('button', { name: 'Advance orbit' }).press('Enter');
    await sample.getByText('Bearing 30°', { exact: true }).waitFor();
    await accessibility(page, 'Studio welcome');
  }
  await choose('Enter a path');
  if (!before) {
    await choose('Hide path');
    await choose('Enter a path');
  }
  await openPath().fill(root);
  await page.route(
    '**/studio-api/open',
    (r) =>
      r.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          error:
            'The project exceeds the snapshot limit (32000 files, 1536 MiB total, 128 MiB per file). Choose a smaller project folder.',
        }),
      }),
    { times: 1 },
  );
  await choose('Open folder');
  await (before ? page.locator('#feedback') : page.locator('#opening-notice'))
    .getByText(/smaller project folder/i)
    .first()
    .waitFor();
  assert.equal(await openPath().inputValue(), root);
  if (!before) {
    const details = page.locator('#opening-notice details');
    await details.locator('summary').press('Enter');
    assert.match(await details.innerText(), /32000/);
    await details.locator('summary').press('Enter');
  }
  await shot('welcome-recovery');
  await choose('Open folder');
  const frame = page.frameLocator('#application-frame'),
    evidence = page.locator('#click-evidence');
  await frame.getByRole('link', { name: 'Route map' }).click();
  await evidence.getByRole('heading', { name: /Route map/ }).waitFor();
  await frame.getByRole('link', { name: 'Back to home' }).click();
  await evidence.getByRole('heading', { name: /Back to home/ }).waitFor();
  await evidence.locator('.code-sheet .at').waitFor();
  if (!before) await evidence.locator('[data-fit-source=auto]').waitFor();
  await shot('evidence', evidence);
  await shot('evidence-workspace');
  if (!before) {
    await accessibility(page, 'Single operation evidence');
    const lines = evidence.locator('.code-sheet > div:visible');
    const measure = () =>
      page.evaluate(() => {
        const panel = document.querySelector('#click-evidence'),
          preview = document.querySelector('.app-grid > .app-frame');
        const bottom = panel.getBoundingClientRect().bottom;
        return {
          mode: panel.dataset.evidenceFit,
          edgeDifference: Math.abs(bottom - preview.getBoundingClientRect().bottom),
          unused: Math.max(
            0,
            bottom - panel.querySelector('.inspector-foot').getBoundingClientRect().bottom,
          ),
          lines: panel.querySelectorAll('.code-sheet > div:not([hidden])').length,
          history: panel.querySelector('select')?.size ?? 0,
        };
      });
    const tall = await measure();
    assert.equal(tall.mode, 'side');
    assert.ok(tall.edgeDifference < 2);
    assert.ok(tall.unused < 48, JSON.stringify(tall));
    assert.ok(tall.lines >= 4, JSON.stringify(tall));
    assert.equal(await evidence.locator('.code-sheet .at b').innerText(), String(recordedLine));
    assert.ok((await evidence.locator('.code-sheet .at .tok-tag').count()) > 0);
    assert.ok(
      await evidence
        .locator('.code-sheet')
        .evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    );
    await page.setViewportSize({ width: 1120, height: 650 });
    await page.waitForFunction(
      (count) =>
        document.querySelectorAll('#click-evidence .code-sheet > div:not([hidden])').length < count,
      tall.lines,
    );
    const compact = await measure();
    assert.ok(compact.edgeDifference < 2);
    await shot('evidence-compact', evidence);
    console.log(JSON.stringify({ evidenceRoom: { tall, compact } }));
    const more = evidence.getByRole('button', { name: 'More lines' });
    await more.click();
    await evidence.getByRole('button', { name: 'Fewer lines' }).waitFor();
    assert.ok((await lines.count()) > compact.lines);
    await evidence.getByRole('button', { name: 'Fewer lines' }).press('Enter');
    await more.waitFor();
    const close = evidence.getByRole('button', { name: 'Close evidence' });
    const history = evidence.locator('#captured-interaction');
    async function step(direction, index) {
      const arrow = evidence.getByRole('button', { name: direction + ' interaction' });
      if (await arrow.isVisible()) await arrow.press('Enter');
      else await history.selectOption({ index });
    }
    await step('Previous', 1);
    await evidence.getByRole('heading', { name: /Route map/ }).waitFor();
    await step('Next', 0);
    await evidence.getByRole('heading', { name: /Back to home/ }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await evidence.getByRole('button', { name: 'Open source file' }).first().click();
    await page.getByRole('heading', { name: 'index.html' }).waitFor();
    await page.getByRole('button', { name: 'Select line ' + recordedLine, exact: true }).waitFor();
    assert.equal(
      await page
        .getByRole('button', { name: 'Select line ' + recordedLine, exact: true })
        .getAttribute('aria-current'),
      'true',
    );
    await choose('Application');
    await close.click();
    await page.locator('#evidence-jump').click();
    await evidence.getByRole('heading', { name: /Back to home/ }).waitFor();
  }
  await choose('Change folder');
  await page.locator('#recent-project-list').getByText('Harbour guide', { exact: true }).waitFor();
  await shot('welcome-recent');
  await page.setViewportSize({ width: 960, height: 680 });
  await overflow();
  await shot('welcome-compact');
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await frame.getByText('Bearing 30°', { exact: true }).waitFor();
  await evidence.locator('button[title^="game.js:"]').first().waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await shot('operation-sequence', evidence);
  if (!before) {
    await accessibility(page, 'Multi-operation evidence');
    const more = evidence.getByRole('button', { name: 'More lines' }).first();
    if (await more.count()) {
      await more.click();
      await evidence.getByRole('button', { name: 'Fewer lines' }).first().click();
    }
    await overflow();
  }
  if (!before) {
    const tiny = path.join(state, 'Harbour note');
    await mkdir(tiny);
    await writeFile(path.join(tiny, 'index.html'), '<main><a href="#home">Harbour note</a></main>');
    await choose('Change folder');
    if (!(await openPath().isVisible())) await choose('Enter a path');
    await openPath().fill(tiny);
    await choose('Open folder');
    await frame.getByRole('link', { name: 'Harbour note' }).click();
    await page.locator('#click-evidence[data-evidence-fit=below]').waitFor();
    const geometry = await page.evaluate(() => {
      const preview = document.querySelector('.app-grid > .app-frame').getBoundingClientRect(),
        panel = document.querySelector('#click-evidence').getBoundingClientRect();
      return {
        widthDifference: Math.abs(preview.width - panel.width),
        verticalGap: panel.top - preview.bottom,
      };
    });
    assert.ok(
      geometry.widthDifference < 2 && geometry.verticalGap >= 0 && geometry.verticalGap < 20,
      JSON.stringify(geometry),
    );
    await shot('evidence-brief');
    await overflow();
    await accessibility(page, 'Compact evidence strip');
  }
  console.log(
    'Opening, recoverable error, recent project, source excerpt, interaction history and orbital sample passed.',
  );
}
