import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import axe from 'axe-core';
import { startWorkbench } from '../lib/server.js';
import { remoteQuery } from '../lib/queries.js';
import { field, pack, sid, span, tid } from './fixtures.js';

async function reflow(page) {
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    'Page must fit the viewport',
  );
}
export async function accessibility(page, label) {
  if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
  const findings = await page.evaluate(async () => {
    const r = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] },
      resultTypes: ['violations'],
    });
    return r.violations.map((v) => [
      v.id,
      v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
    ]);
  });
  assert.deepEqual(findings, [], label);
}

export async function verifyWorkbenchDesign(browser, origin, candidate, baseline) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
  });
  const start = origin + '/#trace=' + candidate;
  try {
    await page.goto(start);
    await page.getByRole('heading', { name: 'Source evidence', exact: true }).waitFor();
    assert.equal(await page.locator('.station:visible').count(), 8);
    const trace = await remoteQuery(origin, 'get_trace', { traceId: candidate });
    const current = trace.spans.find((s) => trace.errorLeaves.includes(s.spanId));
    const evidence = await remoteQuery(origin, 'get_source', {
      traceId: candidate,
      spanId: current.spanId,
    });
    assert.deepEqual(await page.locator('.line-code').allTextContents(), evidence.excerpt.lines);
    assert.equal(await page.locator('.line-ref').innerText(), 'L' + current.source.line);
    assert.ok(
      await page.evaluate(async () => {
        await document.fonts.ready;
        return [
          '600 36px "Barlow Condensed"',
          '400 13px "IBM Plex Mono"',
          '500 14px "Instrument Sans"',
        ].every((font) => document.fonts.check(font));
      }),
    );
    await accessibility(page, 'Execution map and source');
    const archive = page.getByRole('button', { name: 'Trace archive', exact: true });
    await archive.click();
    assert.equal(
      await page.getByLabel('Feature', { exact: true }).evaluate((e) => e === document.activeElement),
      true,
    );
    await accessibility(page, 'Archive dialog');
    await page.keyboard.press('Escape');
    assert.equal(await archive.evaluate((e) => e === document.activeElement), true);
    const first = page.getByRole('button', { name: /^Calculate shipping,/ });
    await first.focus();
    await page.keyboard.press('ArrowRight');
    const focused = await page.evaluate(() => document.activeElement.dataset.spanId);
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      (id) => location.hash.includes(id) && document.activeElement.dataset.spanId === id,
      focused,
    );
    await page.getByRole('button', { name: 'Span list', exact: true }).click();
    const search = page.getByRole('searchbox');
    await search.fill('tariff');
    assert.equal(await page.locator('.operation').count(), 1);
    await page.locator('.operation').click();
    await page.getByRole('heading', { name: 'Read parcel tariff', exact: true }).waitFor();
    assert.equal(await page.getByRole('searchbox').inputValue(), 'tariff');
    await page.getByRole('button', { name: 'Route', exact: true }).click();
    for (const [view, name] of [
      ['architecture', 'Observed architecture'],
      ['impact', 'Observed feature impact'],
      ['compare', 'Compare executions'],
      ['context', 'Agent context'],
    ]) {
      await page.goto(start + '&view=' + view);
      await page.getByRole('heading', { name, exact: true }).waitFor();
      if (view === 'compare') {
        await page.getByLabel('Baseline execution').selectOption(baseline);
        await page.getByRole('heading', { name: 'Added paths' }).waitFor();
      }
      await accessibility(page, view);
    }
    for (const width of [1440, 1024, 820, 768, 390, 320]) {
      await page.setViewportSize({ width, height: width < 550 ? 844 : 960 });
      await page.goto(start);
      await page.getByRole('heading', { name: 'Execution path', exact: true }).waitFor();
      await reflow(page);
      const stops = await page.locator('.station:visible,.mobile-station:visible').count();
      assert.equal(stops, trace.spans.length);
    }
    await page.getByRole('button', { name: /^GET \/availability,/ }).click();
    await page.getByRole('heading', { name: 'GET /availability', exact: true }).waitFor();
    await reflow(page);
    await accessibility(page, 'Phone source');
    const wrap = page.getByRole('button', { name: 'Wrap source lines' });
    assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
    await wrap.click();
    assert.equal(await page.locator('.source-lines').getAttribute('data-wrap'), 'false');
    await reflow(page);
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    await reflow(page);
    await page.getByRole('button', { name: 'Execution path', exact: true }).click();
    await reflow(page);
  } finally {
    await page.close();
  }
}

export async function verifyUnusualTraces(browser) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = await startWorkbench({ root, db: ':memory:', port: 0 });
  const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
  try {
    await page.goto(app.origin);
    await page.getByRole('heading', { name: 'Waiting for a trace' }).waitFor();
    await reflow(page);
    const name = 'long-feature-name.'.repeat(10) + 'complete';
    const values = Array.from({ length: 55 }, (_, i) =>
      span(i + 1, {
        name: 'operation ' + (i + 1),
        parentSpanId: i ? sid(1) : '',
        attributes: i ? [] : [field('tracecode.feature', name)],
      }),
    );
    app.store.ingest(pack(values));
    await page.goto(app.origin + '/#trace=' + tid(1));
    await page.getByRole('searchbox').waitFor();
    await reflow(page);
    await page.getByRole('searchbox').fill('operation 55');
    assert.equal(await page.locator('.operation').count(), 1);
    await page.locator('.operation').click();
    await page.getByText('This operation reported no source location.').waitFor();
    await reflow(page);
    app.store.ingest(pack([span(77, { traceId: tid(2), parentSpanId: sid(98) })]));
    await page.goto(app.origin + '/#trace=' + tid(2));
    await page.locator('.warning').waitFor();
    await reflow(page);
    await page.goto(app.origin + '/#trace=' + tid(99));
    await page.getByRole('heading', { name: 'Execution unavailable' }).waitFor();
    await reflow(page);
  } finally {
    await page.close();
    await app.close();
  }
}
