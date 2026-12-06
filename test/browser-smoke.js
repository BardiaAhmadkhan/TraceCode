import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startWorkbench } from '../lib/server.js';
import { remoteQuery } from '../lib/queries.js';
import { verifyVite } from './vite-integration.js';
import { verifyInvestigationWorkflow } from './investigation-browser.js';
import { verifyDiscovery } from './discovery-browser.js';
import { verifyWorkbenchDesign, verifyUnusualTraces } from './workbench-design.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.env.TRACECODE_TEST_URL;
const local = target ? null : await startWorkbench({ root, db: ':memory:', port: 0, demo: true });
const origin = target || local.origin;
const binaries = [
  process.env.TRACECODE_BROWSER,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const executablePath = binaries.find((file) => file && existsSync(file));
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const exceptions = [];
  page.on('pageerror', (error) => exceptions.push(error.message));
  const shots = process.env.TRACECODE_SCREENSHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const shot = async (name) => {
    if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), fullPage: true });
  };
  await page.goto(origin + '/demo');
  const run = page.getByRole('button', { name: 'Calculate shipping' });
  const count = async () =>
    (await remoteQuery(origin, 'list_features', {})).features.find(
      (f) => f.feature === 'shipping.quote',
    )?.traces ?? 0;
  const before = await count();
  await page.getByRole('button', { name: 'Inspect element' }).click();
  await run.locator('span').click();
  await page.getByRole('status').filter({ hasText: 'ShippingQuote' }).waitFor();
  assert.equal(await count(), before);
  const execute = async (mode, expected) => {
    await page.getByLabel('Carrier response').selectOption(mode);
    await run.click();
    await page.getByText(expected, { exact: true }).waitFor();
    const link = page.getByRole('link', { name: 'Inspect this execution' });
    const id = (await link.getAttribute('href')).split('=')[1];
    let data;
    for (let n = 0; n < 80; n++) {
      try {
        data = await remoteQuery(origin, 'get_trace', { traceId: id });
      } catch {
        /* Independent exporters can arrive in any order. */
      }
      if (data?.spans.length === (mode === 'normal' ? 7 : 8)) break;
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    assert.equal(data?.spans.length, mode === 'normal' ? 7 : 8);
    assert.equal(data.roots.length, 1);
    assert.deepEqual(data.gaps, { missingParents: [], cycleMembers: [] });
    const ui = data.spans.find((s) => s.layer === 'ui');
    assert.equal(ui.source.verification, 'runtime-hash');
    assert.equal(ui.source.symbol, 'ShippingQuote');
    assert.equal(
      data.spans.find((s) => s.service === 'carrier').parentId,
      data.spans.find((s) => s.layer === 'external').spanId,
    );
    assert.equal(data.spans.find((s) => s.layer === 'database').database, 'sqlite');
    assert.ok(data.spans.every((s) => s.featureContext === 'shipping.quote'));
    return id;
  };
  const baseline = await execute('normal', '$8.50 · arrives in 2 business days');
  const candidate = await execute('unavailable', 'Carrier unavailable. Please try again.');
  await shot('sample');
  await page.getByRole('link', { name: 'Inspect this execution' }).click();
  await page.getByRole('heading', { name: 'shipping.quote', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Source evidence' }).waitFor();
  await page.getByText('examples/dispatch/carrier.js:', { exact: false }).first().waitFor();
  await shot('execution');
  await page.getByRole('button', { name: 'Read parcel tariff', exact: false }).click();
  await page.getByText('examples/dispatch/shipping.js:', { exact: false }).first().waitFor();
  await page.getByRole('button', { name: 'Find observed impact' }).click();
  await page.getByRole('heading', { name: 'Observed feature impact' }).waitFor();
  assert.match(await page.locator('#panel table').innerText(), /shipping\.quote/);
  await page.getByRole('link', { name: 'Architecture', exact: true }).click();
  await page
    .getByRole('img', { name: 'Observed calls between services and instrumentation layers' })
    .waitFor();
  await shot('architecture');
  await page.getByRole('link', { name: 'Compare', exact: true }).click();
  await page.getByLabel('Baseline execution').selectOption(baseline);
  await page.getByRole('heading', { name: 'Added paths' }).waitFor();
  assert.match(await page.locator('#panel').innerText(), /Read service advisory/);
  await shot('comparison');
  await page.getByRole('link', { name: 'Agent context', exact: true }).click();
  await page.getByText('View JSON', { exact: true }).click();
  await page.locator('.packet').waitFor();
  const packet = JSON.parse(await page.locator('.packet').innerText());
  assert.equal(packet.traceId, candidate);
  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download JSON' }).click();
  assert.equal((await saved).suggestedFilename(), 'tracecode-' + candidate + '.json');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('link', { name: 'Execution', exact: true }).click();
  await page.getByRole('heading', { name: 'Source evidence' }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', { name: 'Execution path', exact: true }).click();
  await page.getByRole('button', { name: 'GET /availability', exact: false }).click();
  await page.getByRole('heading', { name: 'GET /availability', exact: true }).waitFor();
  assert.ok(await page.locator('.evidence-title').evaluate((el) => el === document.activeElement));
  await shot('mobile');
  await page.reload();
  await page.getByRole('heading', { name: 'Source evidence' }).waitFor();
  assert.equal(await count(), before + 2);
  assert.deepEqual(exceptions, []);
  await verifyWorkbenchDesign(browser, origin, candidate, baseline);
  await verifyUnusualTraces(browser);
  await verifyVite(browser);
  await verifyInvestigationWorkflow(browser);
  await verifyDiscovery(browser, shots);
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        baseline,
        candidate,
        spans: [7, 8],
        sample: 'real browser / HTTP / SQLite / downstream HTTP',
        vite: 'React DOM inspector / keyboard activation / cross-origin export',
        screenshots: shots ?? null,
      },
      null,
      2,
    ),
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await local?.close();
  }
}
