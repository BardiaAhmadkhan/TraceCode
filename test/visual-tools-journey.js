import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { accessibility } from './workbench-design.js';

const theme = (revised) =>
  [
    ':root { --ink: #19392f; --water: #c0dcd5; --paper: #f4efe3; --signal: ' +
      (revised ? '#b25b36' : '#256d64') +
      '; }',
    'body { margin: 0; color: #19392f; background-color: #f4efe3; font: 16px system-ui; }',
    'main { max-width: 960px; margin: auto; padding: 38px; }',
    'header { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #9aafa4; }',
    'h1 { font: 52px Georgia,serif; margin: .25em 0; }',
    'p { margin: .45em 0; }',
    'h2 { font: 28px Georgia,serif; }',
    'small { font: 12px monospace; letter-spacing: .06em; }',
    '.conditions { padding: 32px 0; }',
    '.soundings { display: flex; align-items: end; height: 136px; gap: 4px; padding: 10px 26px; }',
    '.soundings { background-color: ' + (revised ? '#e8cfad' : '#c0dcd5') + '; }',
    '.soundings i { background: var(--signal); flex: 1; }',
    '.stations {\n  border-top: 1px solid #9aafa4;\n}',
    '.station { display: flex; justify-content: space-between; align-items: center; padding: 16px 0; border-bottom: 1px solid #9aafa4; }',
    '.station strong { font-size: 19px; }',
    '.station span { font-variant-numeric: tabular-nums; }',
    'footer { margin-top: 36px; min-height: ' + (revised ? '1050px' : '580px') + '; }',
    '.station em { font-style: normal; }',
    '.reading { color: ' + (revised ? '#893e22' : '#256d64') + '; }',
    '.signal { color: rgb(37 109 100); }',
    '.invalid-example { font-family: "red"; --computed: var(--unknown); }',
  ].join('\n') + '\n';
const markup =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>North inlet</title><link rel="stylesheet" href="theme.css"><main><header><small>INLET FIELD STATION</small><small>Observations · 06:00</small></header><h1>North inlet</h1><p>Water levels at the morning tide.</p><section class="conditions"><h2>Soundings</h2><div class="soundings" aria-label="Tide chart">' +
  Array.from(
    { length: 38 },
    (_, i) => '<i style="height:' + Math.round(35 + 28 * Math.sin(i / 5) + i * 0.8) + '%"></i>',
  ).join('') +
  '</div></section><h2>Station readings</h2><div class="stations">' +
  ['West pier', 'Harbour mouth', 'Outer channel']
    .map(
      (n, i) =>
        '<div class="station"><strong>' +
        n +
        '</strong><span class="reading">' +
        (1.8 + i * 0.4).toFixed(1) +
        ' m</span></div>',
    )
    .join('') +
  '</div><footer><small>Coastal observation log</small></footer></main></html>';

export async function visualToolsJourney(page, state, shots, baseline = false) {
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  const shot = async (name) => {
    if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  };
  async function open(name, files) {
    const folder = path.join(state, name);
    await mkdir(folder);
    for (const [f, value] of Object.entries(files)) await writeFile(path.join(folder, f), value);
    if (await page.getByRole('button', { name: 'Change folder', exact: true }).isVisible())
      await click('Change folder');
    const input = page.getByLabel('Project folder', { exact: true });
    if (!(await input.isVisible())) await click('Enter a path');
    await input.fill(folder);
    await click('Open folder');
    return folder;
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const folder = await open('Inlet field station', { 'index.html': markup, 'theme.css': theme(false) });
  await page.frameLocator('#application-frame').getByRole('heading', { name: 'North inlet' }).waitFor();
  await click('Changes');
  await page.getByText('The next saved version will be available to run beside this one.').waitFor();
  await writeFile(path.join(folder, 'theme.css'), theme(true));
  await click('Application');
  await click('Changes');
  await page.getByLabel('Left version', { exact: true }).selectOption('1');
  await page.getByLabel('Right version', { exact: true }).selectOption('2');
  await page
    .locator('.version-paths')
    .getByRole('button', { name: /theme\.css/ })
    .click();
  await page.locator('.version-file-content .diff-sheet').waitFor();
  await page.locator('.version-file-content').scrollIntoViewIfNeeded();
  if (!baseline) {
    const map = page
      .locator('.version-file-content')
      .getByRole('navigation', { name: 'Edit locations' });
    await map.locator('.edit-track[data-revision="after"] .edit-tick').last().click();
    assert.equal(await map.getByLabel('Select an edit').inputValue(), '2');
    await map.getByLabel('Select an edit').selectOption('0');
    await map.getByRole('button', { name: 'Next edit' }).click();
    await map.getByRole('button', { name: 'Go to selected edit' }).click();
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.editIndex), '1');
    await accessibility(page, 'Saved edit locations');
  }
  await shot('saved-edits');
  const working = page.locator('details.working-files');
  await working.locator(':scope > summary').click();
  await working
    .locator('.review-detail')
    .getByRole('heading', { name: 'theme.css', exact: true })
    .waitFor();
  await working.locator('.diff-sheet').waitFor();
  if (!baseline) {
    const map = working.getByRole('navigation', { name: 'Edit locations' });
    await map.getByLabel('Select an edit').selectOption('2');
    await map.getByRole('button', { name: 'Go to selected edit' }).click();
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.editIndex), '2');
    await map.getByRole('button', { name: 'Previous edit' }).click();
    await accessibility(page, 'Working edit locations');
  }
  await shot('working-edits');
  await working.locator(':scope > summary').click();
  await click('Run side by side');
  const frames = page.locator('.version-frames'),
    left = frames.locator('[data-side="left"] iframe'),
    right = frames.locator('[data-side="right"] iframe');
  for (const f of [left, right])
    await f.contentFrame().getByRole('heading', { name: 'North inlet' }).waitFor();
  if (!baseline) await verifyReveal(page, left, right, shot);
  await shot('compare');
  await click('Stop comparison');
  if (!baseline) {
    await click('Source files');
    await page.getByRole('button', { name: 'theme.css', exact: true }).click();
    const trigger = page.getByRole('button', { name: 'Colors and rules', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Colors and rules in theme.css' });
    await dialog.getByRole('group', { name: 'Declared colors' }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await trigger.evaluate((e) => e === document.activeElement), true);
    await trigger.click();
    await dialog.getByRole('button', { name: /#9aafa4.*3 rules/i }).click();
    await dialog.getByRole('button', { name: '.stations', exact: true }).click();
    const line =
      theme(false)
        .split('\n')
        .findIndex((s) => s.trim().startsWith('border-top:')) + 1;
    const declaration = dialog.getByRole('button', { name: 'Line ' + line, exact: true });
    await declaration.waitFor();
    await shot('file-palette');
    await accessibility(page, 'Stylesheet file dialog');
    await declaration.click();
    await page.waitForFunction((n) => document.activeElement?.dataset.line === String(n), line);
  }
  await open('Field station palette', { 'theme.css': theme(false) });
  await page.getByRole('heading', { name: 'Stylesheets', exact: true }).waitFor();
  if (!baseline) {
    const palette = page.getByRole('group', { name: 'Declared colors' });
    const swatch = palette.getByRole('button', { name: /#256d64.*3 rules/i });
    await swatch.click();
    const choices = page.locator('.style-rule-choice');
    assert.equal(await choices.count(), 3);
    await choices.filter({ hasText: '.signal' }).click();
    await page.getByRole('heading', { name: '.signal', exact: true }).waitFor();
    await page.getByLabel('Find a rule').fill('reading');
    assert.equal(await choices.count(), 1);
    await page.getByLabel('Find a rule').fill('');
    await accessibility(page, 'Declared color navigation');
  }
  await shot('palette');
  if (!baseline) {
    await click('Clear color filter');
    await page.getByLabel('Find a rule').fill('.invalid-example');
    await page.getByRole('heading', { name: '.invalid-example', exact: true }).waitFor();
    assert.equal(await page.locator('.style-rule-detail .style-swatch').count(), 0);
    const result = await page.evaluate(async () => {
      const { styleExplorer } = await import('/studio/project-inspection.js');
      const rules = Array.from({ length: 193 }, (_, i) => ({
        file: 'print.css',
        line: i + 1,
        context: [],
        selector: '.item-' + i,
        properties: [
          { name: 'color', value: i % 2 ? 'red' : '#f00' },
          { name: 'background-color', value: 'var(--paper)' },
          { name: 'border-color', value: 'CanvasText' },
        ],
      }));
      const host = styleExplorer({ rules, errors: [] }, () => {}, null),
        swatches = host.querySelectorAll('.palette-color');
      swatches[0].click();
      const first = host.querySelectorAll('.style-rule-choice').length;
      host.querySelector('.style-index li:last-child button').click();
      return {
        swatches: swatches.length,
        label: swatches[0].getAttribute('aria-label'),
        first,
        last: host.querySelector('.style-index li:last-child').textContent,
      };
    });
    assert.deepEqual(result, {
      swatches: 1,
      label: '#ff0000, 193 rules',
      first: 180,
      last: '.item-192',
    });
  }
  console.log(
    'Compared a real stylesheet edit in two live project versions, inspected both file comparisons, and browsed the stylesheet palette.',
  );
}

async function verifyReveal(page, left, right, shot) {
  const layout = page.getByLabel('Comparison layout');
  await layout.selectOption('reveal');
  const slider = page.getByRole('slider', { name: 'Version reveal' });
  await slider.waitFor();
  const a = await left.elementHandle(),
    b = await right.elementHandle();
  const boxes = await Promise.all([left.boundingBox(), right.boundingBox()]);
  for (const n of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(boxes[0][n] - boxes[1][n]) < 2, n);
  await slider.focus();
  await slider.press('Home');
  assert.equal(await slider.inputValue(), '0');
  await slider.press('End');
  assert.equal(await slider.inputValue(), '100');
  await slider.press('ArrowLeft');
  assert.equal(await slider.inputValue(), '99');
  const track = page.locator('.reveal-divider');
  const edge = await track.boundingBox(),
    port = await left.locator('..').boundingBox();

  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(port.x + port.width * 0.39, edge.y + edge.height * 0.45, { steps: 8 });
  await page.mouse.up();
  const actual = Number(await slider.inputValue());
  assert.ok(Math.abs(actual - 39) <= 2, 'Dragging the divider: ' + actual);
  const hit = await page.evaluate(
    ({ x, y, width, height }) =>
      [0.18, 0.82].map(
        (f) =>
          document.elementFromPoint(x + width * f, y + height * 0.55)?.closest('[data-side]')?.dataset
            .side,
      ),
    port,
  );
  assert.deepEqual(hit, ['left', 'right']);
  const guestA = await a.contentFrame(),
    guestB = await b.contentFrame();
  await guestA.evaluate(() => scrollTo(0, 320));
  await guestB.waitForFunction(() => Math.abs(scrollY - 320) < 2);
  await guestA.evaluate(() => scrollTo(0, 0));
  await guestB.waitForFunction(() => scrollY === 0);
  await accessibility(page, 'Reveal two live versions');
  await shot('reveal');
  const rail = await slider.boundingBox();
  await slider.click({ position: { x: rail.width * 0.7, y: rail.height / 2 } });
  assert.ok(Math.abs(Number(await slider.inputValue()) - 70) < 6, 'One click can set the reveal');
  await page.getByLabel('Preview scale').selectOption('page');
  await page.setViewportSize({ width: 1080, height: 740 });
  await page.waitForFunction(() => {
    const panes = [...document.querySelectorAll('.fitted-viewport iframe')].map((e) =>
      e.getBoundingClientRect(),
    );
    const area = document.querySelector('.reveal-plane').getBoundingClientRect();
    return (
      panes.length === 2 &&
      panes.every((p) => p.width <= area.width + 2 && p.height <= area.height + 2) &&
      Math.abs(panes[0].left - panes[1].left) < 2 &&
      Math.abs(panes[0].width - panes[1].width) < 2
    );
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByLabel('Preview scale').selectOption('width');
  await layout.selectOption('both');
  assert.ok((await a.evaluate((e) => e.isConnected)) && (await b.evaluate((e) => e.isConnected)));
  await layout.selectOption('reveal');
}
