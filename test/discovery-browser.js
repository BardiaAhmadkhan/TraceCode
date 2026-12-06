import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startWorkbench } from '../lib/server.js';
import { recordBatchExample } from '../examples/dispatch-batch/batch.js';
import { accessibility } from './workbench-design.js';
import { pack, span, tid, sid } from './fixtures.js';

export async function verifyDiscovery(browser, shots) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = await startWorkbench({ root, db: ':memory:', port: 0 });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    const batch = await recordBatchExample(app.origin, root);
    const result = page.locator('#trace-list [data-match-id]');
    const find = page.getByRole('button', { name: 'Find matches' });
    const archive = page.getByRole('button', { name: 'Trace archive' });
    await page.goto(app.origin + '/#trace=' + batch.producers[0].traceId);
    await archive.click();
    await page.locator('.symptom-search summary').click();
    await page.getByLabel('Service', { exact: true }).fill('parcel-worker');
    await page.getByLabel('HTTP response code').fill('503');
    await page.getByLabel('Span status', { exact: true }).selectOption('ok');
    await find.click();
    await page.getByText('No retained operations match these filters.').waitFor();
    await page.getByLabel('Span status', { exact: true }).selectOption('error');
    await find.click();
    await result.waitFor();
    assert.match(await result.innerText(), /POST delivery batch/);
    assert.match(await result.innerText(), /HTTP 503/);
    assert.equal(await result.getAttribute('data-match-id'), batch.spanId);
    await accessibility(page, 'Search results in the archive');
    if (shots) await page.screenshot({ path: path.join(shots, 'operation-search.png') });
    await result.focus();
    await page.keyboard.press('Enter');
    const title = page.locator('.evidence-title');
    await page.getByRole('heading', { name: 'POST delivery batch', exact: true }).waitFor();
    assert.ok(await title.evaluate((e) => e === document.activeElement));
    assert.match(await page.locator('.source-path').innerText(), /examples\/dispatch-batch\/batch.js:/);
    await page.getByText('HTTP 503', { exact: true }).waitFor();
    await page.locator('.link-details summary').click();
    const from = page.locator('.linked-spans a').first();
    await from.waitFor();
    assert.equal(await page.locator('.linked-spans a').count(), 2);
    const target = new URL(await from.getAttribute('href'), app.origin).hash;
    assert.ok(batch.producers.some((p) => target.includes(p.traceId) && target.includes(p.spanId)));
    await accessibility(page, 'Selected HTTP operation with linked producer spans');
    if (shots) await page.screenshot({ path: path.join(shots, 'batch-evidence.png'), fullPage: true });
    await from.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'Queue parcel', exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, target);
    await page.locator('.link-details summary').click();
    await page.getByRole('heading', { name: 'Spans linking here (2)' }).waitFor();
    await page.locator('.linked-spans a').filter({ hasText: 'POST delivery batch' }).click();
    await page.getByRole('heading', { name: 'POST delivery batch', exact: true }).waitFor();
    await page.goBack();
    await page.getByRole('heading', { name: 'Queue parcel', exact: true }).waitFor();
    await page.setViewportSize({ width: 320, height: 720 });
    await page.waitForFunction(() => document.querySelector('.source-lines')?.dataset.wrap === 'true');
    assert.ok(
      await page.locator('h1.feature-name').evaluate((heading) => {
        const range = document.createRange();
        range.selectNodeContents(heading.lastChild);
        return range.getClientRects().length === 1;
      }),
    );
    await archive.click();
    await page.getByLabel('HTTP response code').waitFor();
    assert.equal(await page.getByLabel('HTTP response code').inputValue(), '503');
    await result.click();
    await page.getByRole('heading', { name: 'POST delivery batch', exact: true }).waitFor();
    await page.locator('.link-details summary').click();
    await page.locator('.linked-spans a').first().waitFor();
    const wrap = page.getByRole('button', { name: 'Wrap source lines' });
    await wrap.click();
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.setViewportSize({ width: 320, height: 720 });
    assert.equal(await wrap.getAttribute('aria-pressed'), 'false');
    await wrap.click();
    await accessibility(page, 'Phone linked source evidence');
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await archive.click();
    await page.getByRole('button', { name: 'Clear search' }).click();
    await page.locator('#trace-list .trace-item:not([data-match-id])').first().waitFor();
    assert.ok(
      await page.evaluate(() => {
        const d = document.querySelector('dialog');
        return d.scrollWidth <= d.clientWidth + 1;
      }),
    );
    await page.keyboard.press('Escape');
    app.store.ingest(
      pack([span(1, { traceId: tid(10), links: [{ traceId: tid(99), spanId: sid(2) }] })]),
    );
    await page.goto(app.origin + '/#trace=' + tid(10) + '&span=' + sid(1));
    await page.locator('.link-details summary').click();
    await page.getByText('Trace outside this archive', { exact: true }).waitFor();
    assert.equal(await page.locator('.linked-spans a').count(), 0);
    app.store.ingest(pack([span(2, { traceId: tid(99), name: 'Late target' })]));
    await page.getByRole('link', { name: 'Late target' }).waitFor({ timeout: 12000 });
    await page.getByRole('link', { name: 'Late target' }).click();
    await page.getByRole('heading', { name: 'Late target', exact: true }).waitFor();
    app.store.ingest(
      pack([span(2, { traceId: tid(100), links: [{ traceId: tid(99), spanId: sid(2) }] })]),
    );
    await page.getByText('Span links (2)', { exact: true }).waitFor({ timeout: 12000 });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    await app.close();
  }
}
