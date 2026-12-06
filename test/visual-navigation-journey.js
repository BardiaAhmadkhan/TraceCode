import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { accessibility } from './workbench-design.js';

export async function visualNavigationJourney(page, state, shots, baseline = false) {
  const shot = async (name) => {
    if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  };
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: /Orbital survey/ }).waitFor();
  await shot('project-library');
  await click('Assistants');
  await page.getByRole('heading', { name: 'Connect a coding assistant' }).waitFor();
  await page
    .getByText(/Installed ·|Signed in ·|Ready to sign in ·|Client not found/)
    .first()
    .waitFor();
  await shot('assistant-accounts');
  await click('Back to open project');
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  const guest = page.frameLocator('#application-frame');
  await guest.getByRole('button', { name: 'Advance orbit' }).click();
  const evidence = page.locator('#click-evidence');
  await evidence.getByRole('button', { name: 'Work on this interaction' }).waitFor();
  await evidence.locator('.stage-list button[data-span]').first().waitFor();
  await shot('interaction');
  if (!baseline) {
    const chart = evidence.getByRole('navigation', { name: 'Recorded operation timings' });
    const row = chart.getByRole('button').last();
    await row.focus();
    await row.press('Enter');
    const chosen = row.getAttribute('data-operation');
    await page.waitForFunction(
      (id) =>
        document.activeElement?.closest('[data-operation-detail]')?.dataset.operationDetail === id,
      await chosen,
    );
    await accessibility(page, 'Interactive operation timing');
    const check = await page.evaluate(async () => {
      const { recordedTimings, workflowMatrix } = await import('/studio/evidence-navigation.js');
      const example = (id, start, end, other = {}) => ({
        spanId: id,
        name: id,
        layer: 'ui',
        service: 'web',
        clockId: 'one',
        start: String(1750000000000000000n + BigInt(start)),
        end: String(1750000000000000000n + BigInt(end)),
        ...other,
      });
      const inspect = () => {};
      const instants = recordedTimings([example('a', 0, 0), example('b', 40, 40)], inspect);
      const mixed = recordedTimings(
        [example('a', 0, 9), example('b', 5000000, 5000003, { clockId: 'two' })],
        inspect,
      );
      const many = Array.from({ length: 12 }, (_, i) => example('op' + i, i, i + 10));
      many[11].status = 'error';
      const limited = recordedTimings(many, inspect);
      const matrix = workflowMatrix(
        [
          { label: 'Select', layers: ['ui'], operations: 1 },
          { label: 'Save', layers: ['ui', 'database'], operations: 2 },
          { label: 'Older step', available: false },
        ],
        inspect,
      );
      return {
        markers: instants.querySelectorAll('.instant').length,
        readout: instants.querySelectorAll('.timing-value')[1].textContent,
        crossClock: mixed.querySelector('h3').textContent,
        starts: [...mixed.querySelectorAll('.timing-bar')].map((b) =>
          b.style.getPropertyValue('--begin'),
        ),
        important: !!limited.querySelector('.timing-failed'),
        shown: limited.querySelectorAll('button').length,
        one: recordedTimings([example('only', 1, 2)], inspect) === null,
        unavailable: [...matrix.querySelectorAll('tbody tr')].some(
          (row) =>
            row.textContent.includes('Older step') && row.textContent.includes('Recording unavailable'),
        ),
        recorded: matrix.querySelectorAll('td[data-present="true"]').length,
        simple: workflowMatrix([{ layers: ['ui'] }, { layers: ['ui'] }], inspect) === null,
      };
    });
    assert.deepEqual(check, {
      markers: 2,
      readout: '+40 ns',
      crossClock: 'Operation durations',
      starts: ['0%', '0%'],
      important: true,
      shown: 4,
      one: true,
      unavailable: true,
      recorded: 3,
      simple: true,
    });
  }
  await click('Close evidence');
  await page.locator('[data-tab="coding"]').click();
  await page.locator('#task').waitFor();
  await shot('conversation');
  await click('Change folder');
  await page.getByRole('button', { name: /Warehouse schema/ }).click();
  await page.getByRole('button', { name: /parcels, .*columns/i }).waitFor();
  await shot('database');
  await click('Change folder');
  const root = path.join(state, 'Station ledger');
  const source = {
    'index.html':
      '<html lang="en"><title>Station ledger</title><button>Calibrate sensor</button></html>',
    'app/controls/calibrate.js':
      'export function calibrate(reading) {\n  return Math.round(reading * 10) / 10;\n}\n',
    'app/controls/sensors.js': 'export const sensors = ["east", "west"];\n',
    'app/ledger/record.js': 'export const save = (reading) => ({ reading });\n',
    'assets/styles/ledger.css': 'button { color: navy; }\n',
    'README.md': '# Station ledger\n',
    'tests/controls.test.js': '// Calibration checks\n',
  };
  for (let i = 1; i <= 162; i++)
    source['notes/sample-' + String(i).padStart(3, '0') + '.md'] = '# Reading ' + i + '\n';
  for (const [name, body] of Object.entries(source)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await page.locator('[data-tab="files"]').click();
  const browser = page.getByRole('complementary', { name: 'File browser' }),
    field = browser.getByRole('searchbox');
  await field.waitFor();
  await browser.locator('[role=treeitem]').first().waitFor();
  await shot('source-browser');
  if (!baseline) {
    await browser.getByRole('treeitem', { name: 'Open folder app', exact: true }).click();
    await browser.getByRole('treeitem', { name: 'Open folder controls', exact: true }).click();
    await browser.getByRole('treeitem', { name: 'app/controls/calibrate.js', exact: true }).click();
    await page.locator('.source-document h3').getByText('calibrate.js').waitFor();
    await shot('source-folder');
    await field.fill('sample-162');
    await browser.getByRole('treeitem', { name: 'notes/sample-162.md', exact: true }).click();
    await page.locator('.source-document h3').getByText('sample-162.md').waitFor();
    await field.fill('');
    await page.getByRole('button', { name: 'Project root', exact: true }).click();
    const notes = browser.getByRole('treeitem', { name: 'Open folder notes', exact: true });
    if ((await notes.getAttribute('aria-expanded')) !== 'true') await notes.click();
    const earlier = notes.getByRole('treeitem', { name: 'Previous files and folders', exact: true });
    if (await earlier.isVisible()) await earlier.click();
    await notes.getByRole('treeitem', { name: 'More files and folders', exact: true }).click();
    await browser.getByRole('treeitem', { name: 'notes/sample-162.md', exact: true }).waitFor();
    await accessibility(page, 'Folder navigation and search');
  }
  console.log(
    'Reviewed project library, assistant accounts, conversation, application evidence, database schema and source navigation at desktop size.',
  );
}
