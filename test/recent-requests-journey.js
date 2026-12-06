import assert from 'node:assert/strict';
import path from 'node:path';
import { ChatHistory } from '../lib/coding/chat-history.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { accessibility } from './workbench-design.js';

const longTask =
  'Walk me through what happens when someone advances the orbit. I want to understand how the button, the drawing and the bearing readout work together, including how the probe gets back to its starting point.\n\nPlease also explain the sidereal offset in plain language.';
const legacyTask = 'Move the bearing readout closer to the controls.';

function seedRequests(state) {
  const project = { snapshot: { origin: path.join(state, 'Examples', 'orbit') } };
  const history = new RequestHistory(state);
  const chat = new ChatHistory(history);
  function stamp(daysAgo, hour, minute) {
    const date = new Date();
    date.setDate(date.getDate() - daysAgo);
    date.setHours(hour, minute, 0, 0);
    return date.getTime();
  }
  try {
    history.add(
      project,
      'old-request',
      {
        title: 'Orbit controls',
        metrics: { files: 2 },
        brief: {
          intent: 'visual',
          outcome: 'The bearing stays visible.',
          reference: { name: 'orbit-study.png' },
        },
      },
      legacyTask,
      'claude',
      {},
      'mcp',
    );
    history
      .open()
      .prepare('UPDATE requests SET stamp=? WHERE project=? AND id=?')
      .run(stamp(2, 10, 40), history.key(project), 'old-request');
    history.finish(project, 'old-request', {
      phase: 'complete',
      text: 'Moved the bearing beside **Advance orbit**.',
    });
    const turns = [
      [2, 15, 10, 'codex', true, 'Where are the orbit colours defined?'],
      [1, 9, 25, 'claude', false, 'Give the outer orbit a little more contrast.'],
      [1, 14, 48, 'codex', true, longTask],
      [0, 11, 32, 'claude', false, 'Keep the orbit centred when I resize the window.'],
      [0, 16, 8, 'codex', false, 'Make the probe easier to see against the night sky.'],
    ];
    for (const [i, [day, hour, minute, provider, readOnly, task]] of turns.entries()) {
      const row = {
        id: 'orbit-history-' + i,
        at: stamp(day, hour, minute),
        provider,
        readOnly,
        task,
        selection: 'Orbital survey',
        sourceFiles: 2,
        phase: 'working',
        blocks: [],
      };
      chat.begin(project, row);
      chat.save(project, {
        ...row,
        phase: 'complete',
        blocks: [
          {
            kind: 'text',
            text:
              task === longTask
                ? 'The **bearing** advances with the probe.\n\n- One press moves it one marker.\n- A full turn brings it home.'
                : 'I checked the orbit drawing and its controls.',
          },
        ],
      });
    }
  } finally {
    history.close();
  }
}

export async function recentRequestsJourney(page, state, shots, before) {
  seedRequests(state);
  const capture = async (name, locator = page) => {
    if (shots) await locator.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  };
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  await page.locator('[data-tab="files"]').click();
  await page.locator('[data-tab="coding"]').click();
  const open = page.getByRole('button', { name: 'Recent requests', exact: true });
  await capture('coding-desk', page.locator('.conversation-bar'));
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Recent requests' });
  await dialog.locator('.history-entry').last().waitFor();
  assert.equal(await dialog.locator('.history-entry').count(), 6);
  await capture('recent-requests', dialog);
  if (before) return;
  const search = dialog.getByRole('searchbox', { name: 'Search requests' }),
    count = dialog.locator('#history-count');
  const visible = dialog.locator('.history-entry:visible');
  assert.equal(await page.locator('#desk-back,#desk-review').count(), 0);
  // Inside a project the desk title is visually hidden. Recent requests is the only action
  // beside the model settings in the assistant bar.
  assert.equal(await page.locator('.chat-head button:visible').count(), 0);
  const tools = await page.locator('.conversation-tools button:visible').allInnerTexts();
  assert.equal(tools.length, 2);
  assert.equal(tools.at(-1), 'Recent requests');
  assert.equal(await count.innerText(), '6 requests');
  assert.deepEqual(
    await dialog
      .locator('.request-day-label > span')
      .allTextContents()
      .then((a) => a.slice(0, 2)),
    ['Today', 'Yesterday'],
  );
  const long = dialog.locator('.history-entry').filter({ hasText: 'Walk me through' });
  assert.ok(
    await long
      .locator('.request-preview-words')
      .evaluate(
        (n) =>
          n.scrollHeight > n.clientHeight &&
          n.clientHeight <= 2 * parseFloat(getComputedStyle(n).lineHeight) + 1,
      ),
  );
  await accessibility(page, 'Recent requests');
  const fieldTop = (await search.boundingBox()).y;
  await search.fill('SIDEREAL OFFSET');
  assert.equal(await visible.count(), 1);
  assert.match(await count.innerText(), /1 of 6/);
  assert.equal(await visible.locator('.request-preview-words mark').innerText(), 'sidereal offset');
  assert.ok(
    Math.abs((await search.boundingBox()).y - fieldTop) < 1,
    'Filtering keeps the search field in place.',
  );
  assert.ok((await visible.locator('.request-preview-words').innerText()).startsWith('…'));
  await long.locator('.request-summary').focus();
  await page.keyboard.press('Enter');
  assert.equal(await long.locator('.request-full-words').innerText(), longTask);
  assert.equal(await long.locator('.request-full-words mark').innerText(), 'sidereal offset');
  await long.locator('.past-answer summary').click();
  assert.equal(await long.locator('.chat-prose strong').innerText(), 'bearing');
  assert.equal(await long.locator('.chat-prose li').count(), 2);
  await capture('recent-request-expanded', dialog);
  await search.fill('[no matching text]*');
  await dialog.getByText('No matching requests', { exact: true }).waitFor();
  assert.ok(
    Math.abs((await search.boundingBox()).y - fieldTop) < 1,
    'The empty result keeps the field in place.',
  );
  await dialog.getByRole('button', { name: 'Clear search' }).click();
  assert.equal(await visible.count(), 6);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await open.evaluate((n) => n === document.activeElement));
  const draft = page.locator('#task');
  await draft.fill('Keep my unsent notes.');
  await open.click();
  await search.fill('sidereal');
  await long.locator('.request-summary').click();
  const reuse = long.getByRole('button', { name: 'Reuse wording' });
  page.once('dialog', (d) => d.dismiss());
  await reuse.click();
  assert.equal(await draft.inputValue(), 'Keep my unsent notes.');
  assert.ok(await dialog.isVisible());
  page.once('dialog', (d) => d.accept());
  await reuse.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await draft.inputValue(), longTask);
  assert.ok(await draft.evaluate((n) => n === document.activeElement));

  await page.setViewportSize({ width: 960, height: 780 });
  await open.click();
  await search.fill('bearing readout closer');
  const older = dialog.locator('.history-entry').filter({ hasText: legacyTask });
  await older.locator('.request-summary').click();
  assert.match(await older.locator('.request-facts').innerText(), /The bearing stays visible/);
  assert.match(await older.locator('.request-facts').innerText(), /orbit-study\.png/);
  await page.evaluate(() => (document.documentElement.style.fontSize = '175%'));
  assert.ok(
    await dialog.evaluate(
      (d) =>
        d.scrollWidth <= d.clientWidth + 1 &&
        d.querySelector('#history-list').scrollWidth <=
          d.querySelector('#history-list').clientWidth + 1,
    ),
  );
  await capture('recent-requests-large-text', dialog);
  await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
  await older.getByRole('button', { name: 'Forget request' }).click();
  await dialog.getByText('No matching requests', { exact: true }).waitFor();
  assert.equal(await search.inputValue(), 'bearing readout closer');
  assert.ok(await search.evaluate((n) => n === document.activeElement));
  await dialog.getByRole('button', { name: 'Clear search' }).click();
  assert.equal(await visible.count(), 5);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  await page.locator('[data-tab="changes"]').click();
  await page.getByRole('heading', { name: 'Version history', exact: true }).waitFor();
  await page.locator('[data-tab="files"]').click();
  await page.getByRole('region', { name: 'Source files', exact: true }).waitFor();
  await page.locator('[data-tab="coding"]').click();
  assert.equal(await draft.inputValue(), longTask);
  await page.route(
    '**/studio-api/review/requestHistory',
    (route) => route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } }),
    { times: 1 },
  );
  await open.click();
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await visible.first().waitFor();
  assert.equal(await visible.count(), 5);
  while (await visible.count()) {
    const n = await visible.count();
    await visible.first().locator('.request-summary').click();
    await visible.first().getByRole('button', { name: 'Forget request' }).click();
    await page.waitForFunction(
      (n) => document.querySelectorAll('#history-list .history-entry:not([hidden])').length < n,
      n,
    );
  }
  await dialog.getByText('No requests yet', { exact: true }).waitFor();
  assert.ok(
    await dialog
      .getByRole('button', { name: 'Close', exact: true })
      .evaluate((n) => n === document.activeElement),
  );
  await accessibility(page, 'Empty recent requests');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await open.click();
  await dialog.getByText('No requests yet', { exact: true }).waitFor();
  assert.ok(await search.isHidden());
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  // The project may retain more turns than the twenty visible recent requests.
  const store = new RequestHistory(state),
    chat = new ChatHistory(store);
  const project = { snapshot: { origin: path.join(state, 'Examples', 'orbit') } };
  try {
    for (let i = 0; i < 22; i++) {
      const row = {
        id: 'retained-' + i,
        at: Date.now() + i,
        task: 'Review marker ' + i,
        provider: 'codex',
        readOnly: true,
        phase: 'working',
        blocks: [],
      };
      chat.begin(project, row);
      chat.save(project, { ...row, phase: 'complete' });
    }
  } finally {
    store.close();
  }
  await open.click();
  await dialog.getByText('Latest 20 requests', { exact: true }).waitFor();
  assert.equal(await visible.count(), 20);
  await visible.first().locator('.request-summary').click();
  await visible.first().getByRole('button', { name: 'Forget request' }).click();
  await dialog
    .locator('.request-preview-words')
    .filter({ hasText: /^Review marker 1$/ })
    .waitFor();
  assert.equal(await visible.count(), 20);
}
