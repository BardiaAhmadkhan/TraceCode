import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { startWorkbench } from '../lib/server.js';
import { remoteQuery } from '../lib/queries.js';
import { recordLatencyExample } from '../examples/pricing/latency.js';

export async function verifyInvestigationWorkflow(browser) {
  const root = fileURLToPath(new URL('../', import.meta.url)),
    app = await startWorkbench({ root, db: ':memory:', port: 0 });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    const sample = await recordLatencyExample(app.origin, root);
    const report = await remoteQuery(app.origin, 'investigate_trace', { traceId: sample.traceId });
    const delayed = report.findings.find(
      (f) => f.kind === 'latency_increase' && f.operation === 'Lookup shipping tariff',
    );
    assert.ok(delayed);
    await page.route(
      '**/api/query/investigate_trace?*',
      async (route) => {
        await gate;
        await route.continue();
      },
      { times: 1 },
    );
    await page.goto(app.origin + '/#trace=' + sample.traceId + '&span=' + delayed.anchor.spanId);
    await page.getByRole('button', { name: 'Investigate execution', exact: true }).click();
    const baseline = page.getByLabel('Baseline execution');
    await baseline.selectOption(sample.referenceTraceIds[0]);
    await page.getByText('Rooted paths, call counts and error counts match.').waitFor();
    release();
    const lead = page.locator('.finding-list li').filter({ hasText: 'Lookup shipping tariff' }).first();
    await lead.waitFor();
    assert.equal(await baseline.inputValue(), sample.referenceTraceIds[0]);
    await page.getByRole('button', { name: 'Use representative baseline' }).click();
    assert.equal(await baseline.inputValue(), report.history.representativeTraceId);
    await lead.getByRole('link', { name: 'Inspect operation' }).click();
    await page.getByRole('heading', { name: 'Lookup shipping tariff', exact: true }).waitFor();
    assert.match(await page.locator('.source-path').innerText(), /examples\/pricing\/latency\.js:/);
    await page.getByText('Span details', { exact: true }).click();
    await page.getByText('Time outside direct children', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Investigate execution', exact: true }).click();
    await page
      .locator('.finding-list li')
      .filter({ hasText: 'Lookup shipping tariff' })
      .first()
      .getByRole('link', { name: 'Focused agent context' })
      .click();
    await page.getByText('View JSON', { exact: true }).click();
    const packet = JSON.parse(await page.locator('.packet').innerText());
    assert.equal(packet.focus.spanId, delayed.anchor.spanId);
    await page.getByLabel('Context scope').selectOption('');
    await page.waitForFunction(
      () =>
        !location.hash.includes('span=') && document.querySelector('.packet-details')?.open === false,
    );
    await page.getByText('View JSON', { exact: true }).click();
    assert.equal(JSON.parse(await page.locator('.packet').innerText()).focus, undefined);
  } finally {
    release();
    await page.close();
    await app.close();
  }
}
