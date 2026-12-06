import { openProjectView, deskClick, openDetails, closeDetails } from './conversation-steps.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { accessibility } from './workbench-design.js';

export async function studioJourney(page, shots, baseline = false) {
  const click = (name) => deskClick(page, name);
  const metrics = {};
  const frame = page.frameLocator('#application-frame');
  async function capture(key, check = true) {
    for (const [size, width, height] of [
      ['wide', 1440, 900],
      ['narrow', 390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
      });
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
      if (key === 'database' && !baseline) {
        if (size === 'narrow')
          await page.locator('.schema-scroll svg[data-direction="DOWN"]').waitFor();
        await page.waitForFunction(() => {
          const map = document.querySelector('.schema-scroll');
          return map.scrollWidth <= map.clientWidth + 1;
        });
      }
      const id = key + '-' + size;
      metrics[id] = await page.evaluate(() => {
        function box(s) {
          const r = document.querySelector(s)?.getBoundingClientRect();
          return r?.width && r?.height
            ? Object.fromEntries(
                ['x', 'y', 'width', 'height', 'bottom'].map((k) => [k, Math.round(r[k])]),
              )
            : null;
        }
        return {
          width: innerWidth,
          height: innerHeight,
          document: document.documentElement.scrollWidth,
          preview: box('#application-frame'),
          task: box('#task'),
          send: box('#start-task'),
        };
      });
      if (shots)
        await page.screenshot({
          path: path.join(shots, id + '.png'),
          scale: 'css',
          animations: 'disabled',
        });
      if (!baseline) {
        assert.ok(metrics[id].document <= width + 1, id + ' fits its viewport');
        if (key === 'database') {
          const active = page.locator('.studio-nav [aria-current="page"]');
          assert.equal(await active.locator('.current-view-icon').isVisible(), true);
          assert.equal(
            await active.evaluate((node) => getComputedStyle(node, '::before').content),
            'none',
          );
          assert.equal(
            await page
              .locator('.schema-inspector')
              .evaluate((node) => getComputedStyle(node).borderTopWidth),
            '0px',
          );
        }
        if (check) await accessibility(page, id);
      }
    }
    if (!baseline) {
      for (const width of [320, 768, 1024, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          key + ' fits at ' + width,
        );
      }
      if (key === 'desk') {
        const mobile = metrics['desk-narrow'];
        assert.ok(
          mobile.task.y > 0 && mobile.send.bottom < mobile.height - 58,
          'The selected item can be described and sent in the initial narrow viewport',
        );
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  if (shots) await mkdir(shots, { recursive: true });
  await page.locator('#pick').waitFor();
  await capture('home');
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  await frame.getByRole('button', { name: 'Advance orbit' }).waitFor();
  await capture('preview');
  if (!baseline) {
    await click('Coding desk');
    await page.locator('#task').fill('Keep these instructions when I select the first item.');
    await click('Choose in preview');
    await page.locator('.pick-tray[data-ready=true]').waitFor();
    await frame.getByRole('button', { name: 'Advance orbit' }).click();
    await click('Use 1 item');
    await openDetails(page);
    await page.getByRole('heading', { name: 'Source ranges' }).waitFor();
    assert.equal(
      await page.locator('#task').inputValue(),
      'Keep these instructions when I select the first item.',
    );
    await openProjectView(page, 'work');
    await frame.getByText('Bearing 0°').waitFor();
  }

  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await page.getByRole('button', { name: 'Work on this interaction' }).waitFor();
  await capture('interaction');
  await click('Choose items');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await click('Use 1 item');
  await openDetails(page);
  await page.getByRole('heading', { name: 'Source ranges' }).waitFor();
  await closeDetails(page);
  await page.locator('#task').fill('Explain how advancing the orbit changes the bearing.');
  await capture('desk');
  if (!baseline) {
    const draft = await page.locator('#task').inputValue();
    await page.locator('#task').press('Control+k');
    const search = page.getByRole('combobox', { name: 'Search files and views' });
    await search.fill('missing-file-xyz');
    await page.getByText('No matches. Try another name or path.').waitFor();
    await search.press('Escape');
    assert.equal(await page.locator('#task').evaluate((node) => node === document.activeElement), true);
    await page.getByRole('button', { name: 'Find in project' }).click();
    await search.fill('game.js:22');
    await page.getByRole('option', { name: /game\.js.*Line 22/ }).waitFor();
    await capture('finder');
    await search.press('Enter');
    await page.locator('.source-number[aria-current="true"][data-line="22"]').waitFor();
    await click('Coding desk');
    assert.equal(await page.locator('#task').inputValue(), draft);
    await page.locator('#send-settings').click();
    assert.equal(await page.locator('#call-options').evaluate((node) => node.open), true);
    await page.locator('#chat-close-options').click();
  }

  await click('Preview request');
  await page
    .locator('#request-text')
    .getByText(/advancing the orbit/)
    .waitFor();
  await click('Close preview');
  await page.locator('.range-row button').filter({ hasText: 'game.js' }).first().click();
  const editor = page.getByLabel('Working source');
  await editor.waitFor();
  const original = await editor.inputValue();
  assert.match(original, /Math\.PI \/ 6/);
  await editor.fill(original.replace('Math.PI / 6', 'Math.PI / 3'));
  await editor.press('Control+s');
  await page.getByText(/Saved to the working folder/).waitFor();
  await openProjectView(page, 'changes');
  await page.getByText('Inspect current working files', { exact: true }).click();
  await page.locator('.diff-sheet').waitFor();
  assert.match(await page.locator('.diff-sheet').innerText(), /Math\.PI \/ 3/);
  await capture('changes');
  await click('Try feature again');
  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await frame.getByText('Bearing 60°').waitFor();
  await page.locator('.check-table').waitFor();
  await click('Change folder');
  await page.getByRole('button', { name: /Warehouse schema/ }).click();
  await click('parcels, 4 columns');
  await page.locator('.schema-inspector').getByRole('heading', { name: 'parcels' }).waitFor();
  await capture('database');
  if (baseline) {
    await click('Runtime plan');
  } else {
    await page.locator('#run-state').click();
  }
  await capture('runtime');
  if (!baseline) await click('Close details');
  await click('Source files');
  await page.locator('#files').getByRole('heading', { name: 'schema.sql' }).waitFor();
  await capture('files');
  if (shots) await writeFile(path.join(shots, 'measurements.json'), JSON.stringify(metrics, null, 2));
  return metrics;
}
