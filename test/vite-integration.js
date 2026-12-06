import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { tracecode } from '../sdk/vite.js';
import { startWorkbench } from '../lib/server.js';
import { remoteQuery } from '../lib/queries.js';

export async function verifyVite(browser) {
  const root = fileURLToPath(new URL('./vite-app/', import.meta.url));
  const vite = await createServer({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [tracecode()],
    server: { host: '127.0.0.1', port: 0 },
    cacheDir: fileURLToPath(new URL('../node_modules/.vite-tracecode-test', import.meta.url)),
  });
  let collector, page;
  try {
    await vite.listen();
    const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
    collector = await startWorkbench({ root, db: ':memory:', port: 0, allowOrigins: [origin] });
    page = await browser.newPage();
    await page.goto(origin + '/?collector=' + encodeURIComponent(collector.origin));
    const button = page.getByRole('button', { name: 'Save counter · 0' });
    await page.getByRole('button', { name: 'TraceCode · Inspect' }).click();
    await button.click();
    await page.getByText('Counter', { exact: true }).waitFor();
    assert.match(await page.locator('[data-tracecode-widget] code').textContent(), /^main\.tsx:\d+$/);
    const link = await page
      .getByRole('link', { name: 'Open observed executions' })
      .getAttribute('href');
    assert.equal(new URL(link).hash, '#feature=counter.save');
    assert.equal((await remoteQuery(collector.origin, 'list_features', {})).features.length, 0);
    await button.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Save counter · 1' }).waitFor();
    const archive = await browser.newPage();
    try {
      await archive.goto(link);
      await archive.getByRole('heading', { name: 'counter.save', exact: true }).waitFor();
      const [sample] = (await remoteQuery(collector.origin, 'list_traces', {})).traces;
      const data = await remoteQuery(collector.origin, 'get_trace', { traceId: sample.traceId });
      assert.equal(data.spans[0].source.verification, 'runtime-hash');
      assert.equal(data.spans[0].source.symbol, 'Counter');
      assert.equal(data.spans[0].source.file, 'main.tsx');
    } finally {
      await archive.close();
    }
  } finally {
    try {
      await page?.close();
      await vite.close();
    } finally {
      await collector?.close();
    }
  }
}
