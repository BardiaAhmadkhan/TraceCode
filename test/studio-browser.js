import { reviewPresentation } from './review-presentation.js';
import { previewScriptJourney } from './preview-script-journey.js';
import { pickerReadiness } from './picker-readiness.js';
import { recordingHistoryStates } from './recording-history-states.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startWorkbench } from '../lib/server.js';
import { accessibility } from './workbench-design.js';
const root = fileURLToPath(new URL('../', import.meta.url)),
  engine = process.env.TRACECODE_TEST_ENGINE === '1';
const wb = await startWorkbench({ root, db: ':memory:', port: 0, studioHome: true });
const overlapRoot = await mkdtemp(path.join(os.tmpdir(), 'tracecode-overlap-'));
const executablePath = [
  process.env.TRACECODE_BROWSER,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && existsSync(p));
const shots = process.env.TRACECODE_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  page.setDefaultTimeout(18000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const shot = async (n) => {
    if (shots) await page.screenshot({ path: path.join(shots, n + '.png'), fullPage: true });
  };
  await previewScriptJourney(browser);
  await pickerReadiness(context, wb.origin);
  await recordingHistoryStates(context, wb.origin);
  await page.goto(wb.origin + '/studio');
  await reviewPresentation(page);
  await page.getByRole('heading', { name: 'Open a project.' }).waitFor();
  const originalSize = page.viewportSize();
  await page.setViewportSize({ width: 1706, height: 995 });
  const spacing = await page.evaluate(() => {
    const edge = (s) => document.querySelector(s).getBoundingClientRect();
    const content = edge('.welcome-feature'),
      header = edge('.mast-brand');
    return {
      inset: content.left,
      width: content.width,
      viewport: document.documentElement.clientWidth,
      header: header.left,
      samples: edge('.example-list').right,
      right: content.right,
    };
  });
  assert.ok(spacing.width >= spacing.viewport * 0.85);
  assert.ok(Math.abs(spacing.inset - spacing.header) < 2);
  assert.ok(Math.abs(spacing.right - spacing.samples) < 2);
  await page.setViewportSize(originalSize);
  await accessibility(page, 'Project landing');
  await shot('studio-open');
  await page.getByRole('button', { name: 'Enter a path' }).click();
  await page
    .getByLabel('Project folder', { exact: true })
    .fill(path.join(root, 'examples/studio/warehouse'));
  await page.getByRole('button', { name: 'Open folder', exact: true }).click();
  await page.getByRole('heading', { name: 'Schema map' }).waitFor();
  await page.getByRole('button', { name: 'parcels, 4 columns', exact: true }).click();
  assert.match(await page.locator('.schema-inspector').innerText(), /References.*customers/s);
  await page.getByRole('tab', { name: 'Sample rows' }).click();
  await page.getByRole('cell', { name: '101', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Fit', exact: true }).click();
  await accessibility(page, 'Interactive schema');
  await shot('studio-schema');
  await page.getByRole('button', { name: 'Change folder' }).click();
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  const frame = page.frameLocator('#application-frame');
  await frame.getByRole('button', { name: 'Advance orbit' }).click();
  await frame.getByText('Bearing 30°').waitFor();
  const gameSource = page
    .locator('.stage-list')
    .getByRole('button', { name: /game\.js:/ })
    .first();
  if ((await gameSource.getAttribute('aria-expanded')) === 'true') {
    await gameSource.click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('.stage-list button[data-span][title^="game.js:"]')
          ?.getAttribute('aria-expanded') === 'false',
    );
  }
  const excerptRoute = '**/studio-api/evidence?**';
  const unavailable = (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Source temporarily unavailable' }),
    });
  await page.route(excerptRoute, unavailable);
  await gameSource.click();
  await page.getByText('Source excerpt unavailable', { exact: true }).waitFor();
  assert.ok(await page.getByRole('list', { name: 'Interface operations' }).isVisible());
  await page.unroute(excerptRoute, unavailable);
  await page.getByRole('button', { name: 'Retry excerpt' }).click();
  await page.locator('.stage-list .code-sheet .at').waitFor();
  await page.getByRole('button', { name: 'Source files', exact: true }).click();
  await page.getByLabel('Find a file', { exact: true }).fill('game.js');
  await page.getByRole('treeitem', { name: 'game.js', exact: true }).click();
  await page.getByRole('heading', { name: 'game.js' }).waitFor();
  if (engine) {
    await page.getByRole('button', { name: 'Change folder' }).click();
    await page.getByRole('button', { name: /Parcel counter/ }).click();
    await frame.getByRole('button', { name: 'Reserve parcel' }).waitFor({ timeout: 180000 });
    await frame.getByRole('button', { name: 'Reserve parcel' }).click();
    await frame.getByText('Parcel 001 reserved').waitFor();
    await page.locator('.stage-list').getByText('Entered reserveParcel', { exact: true }).waitFor();
    await page.locator('.stage-list').getByText('INSERT SQLite', { exact: true }).waitFor();
    await page.getByRole('list', { name: 'Interface operations' }).locator('.code-sheet .at').waitFor();
    await page.getByRole('list', { name: 'Backend operations' }).locator('.code-sheet .at').waitFor();
    const serverSource = page
      .locator('.stage-list')
      .getByRole('button', { name: /server\.ts:/ })
      .last();
    if ((await serverSource.getAttribute('aria-expanded')) !== 'true') await serverSource.click();
    await page
      .getByRole('list', { name: 'Backend operations' })
      .locator('.code-sheet .at')
      .filter({ hasText: 'reserveParcel' })
      .waitFor();
    const panel = page.locator('#click-evidence');
    await panel
      .getByRole('button', { name: /client\.ts:\d+$/ })
      .first()
      .waitFor();
    const systems = panel.getByRole('navigation', { name: 'Jump to a recorded system' });
    if (shots) {
      await panel.evaluate((node) => {
        node.scrollTop = 0;
      });
      await panel.screenshot({ path: path.join(shots, 'evidence-systems-overview.png'), scale: 'css' });
    }
    const pageOffset = await page.evaluate(() => window.scrollY);
    await systems.getByRole('button', { name: /Database/ }).click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'stage-Database');
    assert.ok(
      await panel.evaluate((node) => {
        const row = node.querySelector('#operations-Database li'),
          box = node.getBoundingClientRect(),
          item = row.getBoundingClientRect();
        return item.top >= box.top && item.bottom <= box.bottom + 1;
      }),
      'The database jump displays its first operation',
    );
    assert.equal(await page.evaluate(() => window.scrollY), pageOffset);
    await accessibility(page, 'Multiple recorded systems');
    if (shots) await panel.screenshot({ path: path.join(shots, 'evidence-systems.png'), scale: 'css' });
    assert.match(await page.locator('#click-evidence').innerText(), /HTTP 201/);
    await shot('studio-click');
    await accessibility(page, 'Full stack click evidence');
    const url = await page.getByRole('link', { name: 'Full trace ↗' }).getAttribute('href');
    const [workbench, traceId] = url.split('/#trace=');
    const data = await (await fetch(workbench + '/api/query/get_trace?traceId=' + traceId)).json();
    const ui = data.spans.find((s) => s.name === 'Click button'),
      request = data.spans.find((s) => s.layer === 'http'),
      backend = data.spans.find((s) => s.kind === 2),
      fn = data.spans.find((s) => s.name === 'Entered reserveParcel');
    assert.ok(ui && request && backend && fn);
    assert.equal(request.parentId, ui.spanId);
    assert.equal(backend.parentId, request.spanId);
    assert.equal(fn.parentId, backend.spanId);
    assert.equal(ui.source.verification, 'runtime-hash');
    assert.equal(fn.source.verification, 'runtime-hash');
    await page.locator('#run-state').click();
    assert.match(await page.locator('#plan').innerText(), /v24\.12\.0/);
    await page.getByRole('button', { name: 'Close details' }).click();
    await page.getByRole('button', { name: 'Change folder' }).click();
    await page.getByRole('button', { name: /Dispatch manifest/ }).click();
    await page.getByText(/3 parcels ready/).waitFor({ timeout: 240000 });
  }
  await writeFile(
    path.join(overlapRoot, 'index.html'),
    '<html><head><title>Independent clicks</title></head><body><button id="slow" data-tracecode-feature="slow">Slow request</button><button id="fast" data-tracecode-feature="fast">Fast request</button><output></output><script src="/client.js"></script></body></html>',
  );
  await writeFile(path.join(overlapRoot, 'ok.json'), '{}');
  await writeFile(
    path.join(overlapRoot, 'client.js'),
    `
    let release;
    const wait=new Promise(resolve=>{release=resolve;});
    document.querySelector('#slow').addEventListener('click',async function slow(){await wait;await fetch('/missing.json');document.querySelector('output').textContent='Both finished';});
    document.querySelector('#fast').addEventListener('click',async function fast(){await Promise.resolve();await fetch('/ok.json');release();});
  `,
  );
  await page.getByRole('button', { name: 'Change folder' }).click();
  if (!(await page.getByLabel('Project folder', { exact: true }).isVisible()))
    await page.getByRole('button', { name: 'Enter a path' }).click();
  await page.getByLabel('Project folder', { exact: true }).fill(overlapRoot);
  await page.getByRole('button', { name: 'Open folder', exact: true }).click();
  await frame.getByRole('button', { name: 'Slow request' }).click();
  await frame.getByRole('button', { name: 'Fast request' }).click();
  await frame.getByText('Both finished').waitFor();
  await page.waitForFunction(async () => {
    const { project, run } = await (await fetch('/studio-api/state')).json();
    if (run.interactions.length !== 2) return false;
    const traces = await Promise.all(
      run.interactions.map((id) =>
        fetch('/studio-api/trace?' + new URLSearchParams({ project: project.id, trace: id })).then(
          (r) => r.json(),
        ),
      ),
    );
    return (
      traces.every((t) => {
        const root = t.spans.find((s) => s.name === 'Click button'),
          calls = t.spans.filter((s) => s.layer === 'http');
        return (
          root &&
          calls.length === 1 &&
          calls[0].parentId === root.spanId &&
          calls[0].httpStatus === (root.feature === 'slow' ? 404 : 200)
        );
      }) &&
      new Set(traces.map((t) => t.spans.find((s) => s.name === 'Click button').feature)).size === 2
    );
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Change folder' }).click();
  await page.getByRole('button', { name: /Warehouse schema/ }).click();
  await page.getByRole('heading', { name: 'Schema map' }).waitFor();
  await page.locator('.schema-scroll svg[data-direction="DOWN"]').waitFor();
  assert.ok(
    await page.locator('.schema-scroll').evaluate((c) => c.scrollWidth <= c.clientWidth + 1),
    'Fit should show the full schema width.',
  );
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await shot('studio-mobile');
  await accessibility(page, 'Phone schema');
  await page.getByRole('button', { name: 'Change folder' }).click();
  await page.getByRole('button', { name: 'Close project', exact: true }).click();
  await page.getByRole('heading', { name: 'Open a project.' }).waitFor();
  await page.getByRole('button', { name: 'Return to project' }).waitFor({ state: 'hidden' });
  assert.equal((await (await fetch(wb.origin + '/studio-api/state')).json()).project, null);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browser.version(),
      folder: true,
      sqlite: true,
      game: true,
      containers: engine,
      fullStackClick: engine,
      independentAsyncClicks: true,
      screenshots: shots ?? null,
    }),
  );
} finally {
  await browser?.close();
  await wb.close();
  await rm(overlapRoot, { recursive: true, force: true, maxRetries: 3 });
}
