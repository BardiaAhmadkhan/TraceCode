import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { startWorkbench } from '../lib/server.js';
import { startPreview } from '../lib/studio/preview.js';
import { spawn } from 'node:child_process';
import { Bridge } from '../lib/studio/engine.js';
import { CodingDesk } from '../lib/coding/controller.js';
const shots = process.env.TRACECODE_SCREENSHOTS;
if (shots) await mkdir(shots, { recursive: true });
const root = path.resolve(import.meta.dirname, '..'),
  folder = await mkdtemp(path.join(os.tmpdir(), 'tracecode-page-journey-'));
let browser, wb, server, desk;
const secrets = ['qa-session-only', 'qa-form-proof', 'qa-password-only'];
const browserErrors = [];
const report =
  '<h1>Private report</h1><button id="report-inspect-total">Inspect total</button><a href="/other-provider">Continue with provider</a><a href="/callback?code=qa-form-proof">Private callback</a><a href="/">Home</a>';
const tabs =
  '<div role="tablist"><button type="button" role="tab" aria-selected="true">Overview</button><button id="prefs" type="button" role="tab" aria-selected="false">Preferences</button></div><p id="panel">Overview panel</p><script>prefs.onclick=()=>{prefs.setAttribute("aria-selected","true");panel.textContent="Preferences panel"};</script>';
const documentFor = (body) =>
  '<!doctype html><html><head><title>Workshop</title></head><body>' + body + '</body></html>';
const login =
  '<form method="POST" target="_blank" action="/sign-in"><label>Project password<input type="password" name="password" autocomplete="current-password"></label><button>Sign in</button></form>';
try {
  await mkdir(path.join(folder, 'guide'));
  await writeFile(
    path.join(folder, 'index.html'),
    '<!doctype html><title>Field notes</title><h1>Field notes</h1><a href="/guide/">Read guide</a>',
  );
  await writeFile(
    path.join(folder, 'guide/index.html'),
    '<!doctype html><title>Guide</title><h1>Guide</h1><a href="/">Home</a><a href="/final.html">Review</a>',
  );
  await writeFile(
    path.join(folder, 'final.html'),
    '<!doctype html><title>Review</title><h1>Review</h1><a href="/">Home</a>',
  );
  await writeFile(path.join(folder, 'report-page.html'), documentFor(report + tabs));
  const key = 'e'.repeat(64);
  wb = await startWorkbench({
    root,
    db: ':memory:',
    port: 0,
    studioHome: true,
    desktop: { key, review: (method, args) => desk.call(method, args) },
  });
  const studio = await wb.getStudio();
  desk = new CodingDesk(studio, () => {}, path.join(folder, '.tracecode', 'user'));
  await studio.open(folder);
  const run = studio.current.run;
  await run.job;
  assert.equal(run.status, 'running');
  browser = await chromium.launch({
    executablePath: [
      process.env.TRACECODE_BROWSER,
      chromium.executablePath(),
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    ].find((v) => v && existsSync(v)),
    headless: true,
  });
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  await ctx.route(wb.origin + '/**', (route) =>
    route.continue({ headers: { ...route.request().headers(), 'x-tracecode-desktop': key } }),
  );
  let activations = 0;
  await ctx.exposeBinding('fixtureDesktop', async ({ frame, page }, method, args) => {
    if (frame !== page.mainFrame() || !frame.url().startsWith(wb.origin + '/studio'))
      throw Error('Fixture restricted to Studio');
    if (method === 'activate') return Boolean(++activations);
    if (method === 'clients') return { clients: [] };
    if (method === 'preference') return {};
    return desk.call(method, args);
  });
  await ctx.addInitScript(
    ({ origin }) => {
      if (location.origin !== origin || window !== top) return;
      let listener;
      window.tracecodeDesktop = {
        addEventListener: (t, l) => {
          if (t === 'message') listener = l;
        },
        postMessage: (m) =>
          window.fixtureDesktop(m.method, m.args).then(
            (value) => listener?.({ data: { id: m.id, value } }),
            (e) => listener?.({ data: { id: m.id, error: e.message } }),
          ),
      };
    },
    { origin: wb.origin },
  );
  const page = await ctx.newPage();
  page.on('pageerror', (e) => {
    browserErrors.push(e.message);
    if (process.env.TRACECODE_PAGES_DEBUG) console.log('Studio error', e.message);
  });
  page.setDefaultTimeout(12000);
  await page.goto(wb.origin + '/studio');
  let frame = page.frameLocator('#application-frame');
  await frame.getByRole('heading', { name: 'Field notes' }).waitFor();
  await page.getByRole('button', { name: 'Pages', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: 'App pages' });
  await dialog.getByRole('button', { name: /Review.*final\.html/ }).waitFor();
  if (shots) await dialog.screenshot({ path: path.join(shots, 'page-navigator.png') });
  await dialog.getByRole('button', { name: /Review.*final\.html/ }).click();
  await frame.getByRole('heading', { name: 'Review' }).waitFor();
  // A real local HTTP application implements its own session, redirect, CSRF and onboarding.
  // The test transport uses the same preview gateway entry point as a sandbox bridge.
  let onboarded = false,
    allowed = 0;
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    if (req.method === 'POST' && req.headers.origin !== 'http://' + req.headers.host) {
      res.writeHead(403);
      return res.end('Origin check failed');
    }
    const account = req.headers.cookie?.includes('session=qa-session-only');
    const html = (body) => {
      res.setHeader('content-type', 'text/html');
      res.end(documentFor(body));
    };
    const redirect = (to, status = 303) => {
      res.writeHead(status, { location: to });
      res.end();
    };
    if (url.pathname === '/sign-in' && req.method === 'POST') {
      let body = '';
      for await (const s of req) body += s;
      if (new URLSearchParams(body).get('password') !== secrets[2]) {
        res.writeHead(403);
        return res.end();
      }
      res.setHeader('set-cookie', 'session=' + secrets[0] + '; Path=/; HttpOnly; SameSite=Strict');
      return redirect('/welcome');
    }
    if (url.pathname === '/sign-in') return html('<h1>Sign in</h1>' + login);
    if (url.pathname === '/report' && !account) return redirect('/sign-in');
    if (url.pathname === '/report' && account && !onboarded) return redirect('/welcome');
    if (url.pathname === '/welcome') {
      if (!account) return redirect('/sign-in');
      return html(
        '<h1>Welcome</h1><button id="next">Set up workspace</button><section id="stage"></section><script>next.onclick=()=>{history.pushState({}, "", "#/preferences");const finish=document.createElement("button");finish.id="finish";finish.textContent="Finish setup";stage.append(finish);document.getElementById("finish").onclick=async()=>{const r=await fetch("/finish",{method:"POST",headers:{Authorization:"Bearer qa-form-proof","X-CSRFToken":"qa-form-proof"}});if(r.ok)location.assign("/report");};};</script>',
      );
    }
    if (
      url.pathname === '/finish' &&
      req.method === 'POST' &&
      account &&
      req.headers.authorization === 'Bearer ' + secrets[1] &&
      req.headers['x-csrftoken'] === secrets[1]
    ) {
      onboarded = true;
      allowed++;
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname === '/report') {
      res.setHeader('content-type', 'text/html');
      return res.end(await readFile(path.join(folder, 'report-page.html')));
    }
    if (url.pathname === '/other-provider')
      return redirect('https://identity.example.invalid/authorize?state=qa-form-proof');
    return html('<h1>Workshop</h1><a href="/report">Report</a>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await run.preview.close();
  const original = run.target;
  run.target = { ...original, adapter: 'oci', framework: 'Fixture' };
  run.browserSurface = null;
  const helper = spawn(
    process.execPath,
    ['-e', await readFile(path.join(root, 'lib/studio/guest/bridge.cjs'), 'utf8'), String(port)],
    {
      env: { ...process.env, TRACECODE_BRIDGE_HTTP_ONLY: '1' },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const bridge = new Bridge(helper, run);
  run.runner = {
    bridge,
    async close() {
      if (helper.exitCode !== null || helper.signalCode) return;
      const closed = once(helper, 'close');
      helper.stdin.end();
      const timer = setTimeout(() => helper.kill(), 2200);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  await bridge.ready;
  run.preview = await startPreview(run, wb.origin);
  await page.reload();
  frame = page.frameLocator('#application-frame');
  await frame.getByRole('link', { name: 'Report' }).click();
  await frame.getByRole('heading', { name: 'Sign in' }).waitFor();
  await page.getByRole('button', { name: 'Pages', exact: true }).click();
  dialog = page.getByRole('dialog', { name: 'App pages' });
  const popup = ctx.waitForEvent('page');
  await dialog.getByRole('link', { name: 'Open in a separate window' }).click();
  const room = await popup;
  room.setDefaultTimeout(16000);
  room.on('pageerror', (e) => browserErrors.push(e.message));
  let outbound = 0;
  await ctx.route('https://identity.example.invalid/**', (r) => {
    outbound++;
    return r.abort();
  });
  const project = room.frameLocator('iframe');
  await project.getByLabel('Project password').fill(secrets[2]);
  await project.getByRole('button', { name: 'Sign in', exact: true }).click();
  await project.getByRole('heading', { name: 'Welcome' }).waitFor();
  await project.getByRole('button', { name: 'Set up workspace' }).click();
  await room.getByRole('button', { name: 'Pages', exact: true }).click();
  await room.locator('.page-now code').getByText('/welcome#/preferences', { exact: true }).waitFor();
  await room.getByRole('button', { name: 'Close', exact: true }).click();
  await project.getByRole('button', { name: 'Finish setup' }).click();
  await project.getByRole('heading', { name: 'Private report' }).waitFor();
  assert.equal(allowed, 1);
  await room.getByRole('button', { name: 'Pages', exact: true }).click();
  await room.getByRole('button', { name: /Preferences Open/ }).click();
  await project.getByText('Preferences panel').waitFor();
  assert.equal(await project.locator('body').evaluate(() => location.pathname), '/report');
  await room.getByRole('button', { name: 'Choose items', exact: true }).click();
  await page.locator('.pick-tray[data-ready="true"]').waitFor();
  await project.getByRole('button', { name: 'Inspect total' }).click();
  await page.waitForFunction(() =>
    document.querySelector('.pick-list li')?.title.includes('report-page.html'),
  );
  if (shots) await room.screenshot({ path: path.join(shots, 'project-session.png') });
  await room.getByRole('button', { name: 'Save and keep browsing' }).click();
  await page.locator('.preview-request:not([hidden])').waitFor();
  assert.match(
    await page.locator('.preview-request').innerText(),
    /1 selected item|1 item|1 preview group/i,
  );
  assert.equal(activations, 0);
  // Finishing a choice in the session window brings TraceCode forward on its Coding desk.
  await room.getByRole('button', { name: 'Choose items', exact: true }).click();
  await page.locator('.pick-tray[data-ready="true"]').waitFor();
  await project.getByRole('button', { name: 'Inspect total' }).click();
  await room.getByRole('button', { name: 'Use 1 item', exact: true }).click();
  await room.getByText('Sent to your request in TraceCode.').waitFor();
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'coding');
  assert.equal(activations, 1);
  if (shots) await room.screenshot({ path: path.join(shots, 'project-session-sent.png') });
  // Returning to Application in TraceCode gives the window its tools back.
  await page.locator('[data-tab="work"]').click();
  await room.getByRole('button', { name: 'Record workflow', exact: true }).waitFor();
  assert.equal(await room.locator('#notice .sent').count(), 0);
  await room.getByRole('button', { name: 'Record workflow', exact: true }).click();
  await page.getByText('Use the project as you normally would.').waitFor();
  await project.getByRole('button', { name: 'Inspect total' }).click();
  await room.getByRole('button', { name: 'Finish recording' }).click();
  await room.getByRole('button', { name: 'Use workflow' }).waitFor();
  assert(studio.current.workflowArchive.list().length > 0);
  await room.getByRole('button', { name: 'Pages', exact: true }).click();
  assert(!(await room.getByRole('dialog').innerText()).includes(secrets[1]));
  await room.getByRole('button', { name: 'Close', exact: true }).click();
  await project.getByRole('link', { name: 'Continue with provider' }).click();
  await project.getByRole('heading', { name: 'This step uses an external service' }).waitFor();
  assert.equal(outbound, 0);
  const independent = await startPreview(run, wb.origin);
  try {
    const other = await ctx.newPage();
    await other.goto(independent.origin + '/report');
    await other.getByRole('heading', { name: 'Sign in' }).waitFor();
    await other.close();
  } finally {
    await independent.close();
  }
  await room.getByRole('button', { name: 'Close review' }).click();
  await page.locator('#draft-recording').waitFor({ state: 'hidden' });
  // An unexpected window close must still leave a reviewable record in Studio.
  await room.getByRole('button', { name: 'Record workflow', exact: true }).click();
  await page.getByText('Use the project as you normally would.').waitFor();
  await project.getByRole('link', { name: 'Return to the application' }).click();
  await page.waitForFunction(() =>
    document.querySelector('#workflow-list summary')?.textContent.includes('1 step'),
  );
  await room.close();
  await page
    .frameLocator('#application-frame')
    .getByText(/Reopen the session window/)
    .waitFor();
  await page.getByRole('button', { name: 'Finish recording', exact: true }).click();
  await page.getByRole('button', { name: 'Use workflow', exact: true }).waitFor();
  assert.equal(studio.current.workflowArchive.list().length, 2);
  await page.getByRole('button', { name: 'Close review' }).click();
  await page.getByRole('button', { name: 'Return to embedded preview' }).click();
  await frame.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.deepEqual(browserErrors, []);
  console.log(
    'Passed page discovery, Strict cookie login, CSRF, hash and state-only views, verified source pick, archived workflow, external dependency, run isolation and embedded return.',
  );
} finally {
  await browser?.close();
  await wb?.close();
  await desk?.close();
  server?.closeAllConnections();
  server?.close();
  await rm(folder, { recursive: true, force: true });
}
