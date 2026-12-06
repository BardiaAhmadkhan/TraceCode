import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export async function recordingHistoryStates(context, origin) {
  const html = await readFile(new URL('../web/studio/index.html', import.meta.url), 'utf8');
  const dialog = html.match(/<dialog id="recorded-workflows"[\s\S]*?<\/dialog>/)[0];
  const page = await context.newPage();
  try {
    await page.route('**/recording-history-case', (r) =>
      r.fulfill({
        contentType: 'text/html',
        body: '<html lang="en"><main><button id="open">Open</button>' + dialog + '</main></html>',
      }),
    );
    await page.goto(origin + '/recording-history-case');
    await page.evaluate(async () => {
      const { createRecordingHistory } = await import('/studio/recordings.js');
      const make = (id, name) => ({
        id,
        first: 'Click Start',
        last: 'Click ' + name,
        count: 2,
        stamp: 1000,
      });
      const rows = [make('a', 'Delayed'), make('b', 'Partial'), make('c', 'Unavailable')];
      const base = {
        traceId: 'good',
        label: 'Click Select parcel',
        operations: 7,
        layers: ['ui'],
        files: ['parcel.js'],
      };
      const expired = { traceId: 'lost', label: 'Click Print', available: false };
      const data = (id) => ({
        steps: id === 'c' ? [expired, { ...expired, ambiguous: true }] : [base, expired],
        incomplete: true,
        selection: { kind: 'workflow', id, traceIds: id === 'c' ? [] : ['good'] },
      });
      const history = createRecordingHistory({
        current: () => ({ id: 'project', rows, canInspect: true }),
        inspect: () => {},
        use: (s) => (window.used = s),
        post: async (_name, { id }) => {
          if (id === 'a') await new Promise((r) => (window.releaseSlow = r));
          return data(id);
        },
      });
      const open = document.querySelector('#open');
      open.onclick = () => history.open(open);
    });
    const open = page.locator('#open');
    await open.click();
    await page.getByRole('button', { name: /Partial/ }).click();
    const detail = page.locator('#recorded-detail');
    await detail.getByRole('heading', { name: 'Partial', exact: true }).waitFor();
    await page.evaluate(() => window.releaseSlow());
    assert.equal(await detail.locator('.recording-step[data-available=false]').count(), 1);
    assert.equal(await detail.locator('.recording-step[data-available=false] button').count(), 0);
    await detail.getByRole('button', { name: 'Use 1 available step', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.used.traceIds), ['good']);
    await open.click();
    await page.getByRole('button', { name: /Unavailable/ }).click();
    await detail.getByText('Multiple recording roots', { exact: true }).waitFor();
    assert(await detail.getByRole('button', { name: 'Use 0 available steps' }).isDisabled());
    assert.equal(await detail.locator('.step-open:is(button)').count(), 0);
    await page.keyboard.press('Escape');
    assert(await open.evaluate((e) => e === document.activeElement));
  } finally {
    await page.close();
  }
}
