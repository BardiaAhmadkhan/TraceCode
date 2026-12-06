import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { topologyFiles, writeFixture } from './service-fixture.mjs';

const option = (key) => {
  const i = process.argv.indexOf(key);
  return i < 0 ? null : process.argv[i + 1];
};
const app = option('--app');
const waitsForPeer = process.argv.includes('--peer-dependent');
const moduleAt = (f) =>
  app ? pathToFileURL(path.resolve(app, f)) : new URL('../' + f, import.meta.url);
const { startWorkbench } = await import(moduleAt('lib/server.js'));
const { call } = await import(moduleAt('lib/studio/engine.js'));
const layouts = option('--layout')
  ? [option('--layout')]
  : ['standalone', 'separate', 'shared', 'integrated'];
const executablePath = [
  process.env.TRACECODE_BROWSER,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => p && existsSync(p));
const browser = await chromium.launch({ headless: true, executablePath });
async function exercise(layout) {
  assert.ok(['standalone', 'separate', 'shared', 'integrated'].includes(layout));
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-topology-flow-'));
  const context = await browser.newContext(),
    key = randomBytes(24).toString('hex');
  let wb, lease, provider, studio;
  try {
    const files = topologyFiles(layout);
    if (waitsForPeer) {
      assert.equal(layout, 'integrated', 'A peer-dependent frontend requires the integrated layout.');
      // The frontend cannot bind until an undeclared runtime dependency is ready.
      // Starting it must leave the remaining service scans free to make progress.
      files['client/serve.mjs'] = [
        "for (;;) { try { const r=await fetch('http://calendar:8082/v1/item'); if(r.ok) break; } catch {} await new Promise(r=>setTimeout(r,200)); }",
        files['client/serve.mjs'],
      ].join('\n');
    }
    await writeFixture(fs, path, folder, files);
    wb = await startWorkbench({
      root: folder,
      db: ':memory:',
      port: 0,
      studioHome: true,
      desktop: { key },
    });
    studio = await wb.getStudio();
    await context.route(wb.origin + '/**', (route) =>
      route.continue({ headers: { ...route.request().headers(), 'x-tracecode-desktop': key } }),
    );
    const page = await context.newPage(),
      outside = [];
    page.setDefaultTimeout(25000);
    page.on('request', (r) => {
      if (['14801', '14802'].includes(new URL(r.url()).port)) outside.push(r.url());
    });
    await page.goto(wb.origin + '/studio');
    await page.getByRole('button', { name: 'Enter a path' }).click();
    await page.getByLabel('Project folder', { exact: true }).fill(folder);
    const open = page.waitForResponse(
      (r) => r.url() === wb.origin + '/studio-api/open' && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Open folder', exact: true }).click();
    assert.equal((await open).status(), 200);
    const p = studio.current,
      run = p.run;
    assert.equal(p.launchChoices.length, 1);
    assert.ok(run);
    lease = p.snapshot.lease.id;
    const started = performance.now();
    const ready = run.job.then(() => Math.round(performance.now() - started));
    const frameLocator = page.frameLocator('#application-frame');
    await frameLocator
      .getByRole('textbox', { name: 'Working note' })
      .fill('unsent working note', { timeout: waitsForPeer ? 360000 : 120000 });
    const visibleMs = Math.round(performance.now() - started);
    const typedWhileConnecting = !!run.startup?.pending.size;
    const servicesScannedAtInput = run.security?.checks
      .filter(
        (check) => check.status === 'passed' && check.subject.startsWith('container filesystem for '),
      )
      .map((check) => check.subject.slice('container filesystem for '.length));
    if (layout === 'integrated' && !waitsForPeer) {
      assert.ok(servicesScannedAtInput.includes(run.target.composition.primary));
      assert.ok(
        servicesScannedAtInput.length < run.target.composition.services.length,
        'The scanned page should be usable while another container is still being prepared.',
      );
    }
    const servicesReadyMs = await ready;
    if (!waitsForPeer && ['standalone', 'separate', 'integrated'].includes(layout))
      assert.equal(
        typedWhileConnecting,
        true,
        'Frontend should accept input during private service preparation.',
      );
    provider = p.snapshot.provider;
    const initial = run.state();
    assert.equal(initial.status, 'running', initial.error);
    assert.equal(initial.services?.length, 2, JSON.stringify(initial.services));
    assert.ok(
      initial.services.every((s) => s.status === 'running'),
      JSON.stringify({
        services: initial.services,
        issue: run.engineIssue,
        output: initial.output?.slice(-1800),
      }),
    );
    assert.equal(
      run.serviceRuns.size,
      { standalone: 2, separate: 2, shared: 1, integrated: 0 }[layout],
    );
    const origin = run.preview.origin;
    await frameLocator.getByText('ledger and calendar', { exact: true }).waitFor();
    await frameLocator.getByRole('button', { name: 'Check both services' }).click();
    await frameLocator.getByText('ledger + calendar', { exact: true }).waitFor();
    const frame = page.frames().find((f) => f.url().startsWith(origin + '/'));
    assert.ok(frame);
    assert.equal(
      await frame.getByRole('textbox', { name: 'Working note' }).inputValue(),
      'unsent working note',
    );
    const get = (service, route, options) =>
      frame.evaluate(
        async ({ service, route, options }) => {
          const url =
            (service === 'ledger' ? 'http://127.0.0.1:14801' : 'http://localhost:14802') +
            '/v1/' +
            route;
          const r = await fetch(url, { credentials: 'include', ...options });
          return {
            status: r.status,
            data: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text(),
          };
        },
        { service, route, options },
      );
    for (const service of ['ledger', 'calendar']) {
      assert.equal((await get(service, 'go')).data.route, '/v1/receipt');
      assert.equal((await get(service, 'session')).status, 200);
    }
    for (const service of ['ledger', 'calendar'])
      assert.equal((await get(service, 'item')).data.cookie, 'session=' + service);
    const post = await get('ledger', 'order', {
      method: 'POST',
      body: 'three boxes',
      headers: { 'idempotency-key': 'local-order-3' },
    });
    assert.equal(post.data.service, 'ledger');
    assert.equal(post.data.body, 'three boxes');
    assert.equal(post.data.operation, 'local-order-3');
    assert.equal(
      await frame.evaluate(async () => (await fetch('/.tracecode/service/v1/item')).status),
      403,
    );
    const credentials = await frame.evaluate(async () => {
      const url = 'http://localhost:14802/v1/item';
      const none = await (await fetch(url)).json();
      const explicit = await (await fetch(new Request(url, { credentials: 'include' }))).json();
      const xhr = (withCredentials) =>
        new Promise((resolve, reject) => {
          const x = new XMLHttpRequest();
          x.open('GET', url);
          x.withCredentials = withCredentials;
          x.onload = () => resolve(JSON.parse(x.responseText).cookie);
          x.onerror = reject;
          x.send();
        });
      return [none.cookie, explicit.cookie, await xhr(false), await xhr(true)];
    });
    assert.deepEqual(credentials, ['', 'session=calendar', '', 'session=calendar']);
    for (const [failed, healthy, port] of [
      ['calendar', 'ledger', 14801],
      ['ledger', 'calendar', 14802],
    ]) {
      const peer = run.target.companions.find((c) => c.routes.some((r) => r.port === port));
      const before = run.endpoints.get(peer.key);
      assert.equal((await get(failed, 'finish', { method: 'POST' })).status, 200);
      const retry = page.getByRole('button', { name: 'Retry unavailable services' });
      await retry.waitFor({ timeout: 35000 });
      assert.equal((await get(failed, 'item')).status, 503);
      assert.equal((await get(healthy, 'item')).data.service, healthy);
      await retry.click();
      await frameLocator.getByRole('button', { name: 'Check both services' }).waitFor();
      await page.waitForFunction(
        () => !document.querySelector('[data-service-health]:not([hidden])'),
        {},
        { timeout: 100000 },
      );
      assert.ok(
        run.state().services.every((s) => s.status === 'running'),
        JSON.stringify(run.state().services),
      );
      assert.equal((await get(failed, 'item')).data.service, failed);
      assert.equal(run.endpoints.get(peer.key).run, before.run);
      assert.equal(run.endpoints.get(peer.key).bridge, before.bridge);
      assert.equal(p.run, run);
      assert.equal(run.preview.origin, origin);
      assert.equal(
        await frame.getByRole('textbox', { name: 'Working note' }).inputValue(),
        'unsent working note',
      );
    }
    assert.deepEqual(outside, []);
    return {
      layout,
      services: 2,
      childRuntimes: run.serviceRuns.size,
      ...(waitsForPeer && { frontendRequiredLaterPeer: true }),
      ...(layout === 'integrated' && { servicesScannedAtInput }),
      visibleMs,
      servicesReadyMs,
      typedWhileConnecting,
      initialRequestsSucceeded: 2,
      click: true,
      redirects: 2,
      isolatedCookies: 2,
      credentialModes: 4,
      recoveries: 2,
      post: true,
      healthyPeerPreserved: true,
      formPreserved: true,
      hostRequests: outside.length,
    };
  } finally {
    await context.close();
    provider ??= studio?.current?.snapshot.provider;
    await wb?.close();
    try {
      if (provider && lease)
        for (const args of [
          ['ps', '-aq'],
          ['volume', 'ls', '-q'],
          ['network', 'ls', '-q'],
          ['image', 'ls', '-q'],
        ])
          assert.equal(
            (await call(provider, [...args, '--filter', 'label=org.tracecode.session=' + lease]))
              .toString()
              .trim(),
            '',
            'Release ' + args[0] + ' for ' + layout,
          );
    } finally {
      await fs.rm(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
try {
  const results = [];
  for (const layout of layouts) {
    console.log('Opening ' + layout);
    const result = await exercise(layout);
    results.push({ ...result, cleanup: true });
    console.log(JSON.stringify(results.at(-1)));
  }
  if (option('--out')) await fs.writeFile(option('--out'), JSON.stringify(results, null, 2) + '\n');
} finally {
  await browser.close();
}
