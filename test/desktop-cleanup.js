// Desktop lifecycle qualification. Each termination targets a newly spawned
// test process or a UUID from this test's private temp directory.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { detectEngine, call } from '../lib/studio/engine.js';
import pkg from '../package.json' with { type: 'json' };
import { desktopExecutable } from '../desktop/package-posix.mjs';
const posix = process.platform !== 'win32';
const pause = (ms) => new Promise((r) => setTimeout(r, ms)),
  exec = promisify(execFile);
const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-desktop-lifetime-')),
  temp = path.join(root, 'tmp'),
  live = path.join(root, 'web'),
  other = path.join(root, 'other');
const exe =
  process.env.TRACECODE_TEST_EXE ??
  (posix
    ? desktopExecutable(
        fileURLToPath(new URL('../', import.meta.url)),
        pkg.version,
        process.platform,
        process.arch,
      )
    : fileURLToPath(
        new URL('../output/desktop/win-x64-' + pkg.version + '/TraceCode.exe', import.meta.url),
      ));
const leases = path.join(
  temp,
  'tracecode-sessions-' + createHash('sha256').update(os.homedir()).digest('hex').slice(0, 12),
);
const windows = [];
async function wait(check, limit = 65000) {
  const end = Date.now() + limit;
  do {
    const r = await check();
    if (r) return r;
    await pause(180);
  } while (Date.now() < end);
  throw Error('Timed out waiting for ' + check.toString().slice(0, 125));
}
async function launch(profile) {
  const socket = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => socket.once('listening', r));
  const port = socket.address().port;
  await new Promise((r) => socket.close(r));
  const env = {
    ...process.env,
    TRACECODE_NODE: process.execPath,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    TRACECODE_DESKTOP_STATE: path.join(root, profile),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port,
  };
  const app = spawn(
      exe,
      posix ? ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port] : [],
      { env, windowsHide: false, stdio: 'ignore' },
    ),
    closed = new Promise((resolve) => app.once('exit', resolve));
  const w = { app, closed };
  windows.push(w);
  const base = 'http://127.0.0.1:' + port;
  await wait(
    () =>
      fetch(base + (posix ? '/json/list' : '/json/version')).then(
        async (r) =>
          r.ok && (!posix || (await r.json()).some((t) => t.title === 'Project Studio · TraceCode')),
        () => false,
      ),
    45000,
  );
  w.browser = await chromium.connectOverCDP(base);
  w.page = await wait(() =>
    w.browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().endsWith('/studio')),
  );
  w.page.setDefaultTimeout(25000);
  await w.page.waitForFunction(
    () => typeof document.querySelector('#path-toggle')?.onclick === 'function',
  );
  await w.page.getByRole('button', { name: 'Open project folder', exact: true }).waitFor();
  return w;
}
async function open(w, folder) {
  const p = w.page;
  const input = p.getByLabel('Project folder', { exact: true });
  if (!(await input.isVisible())) await p.getByRole('button', { name: 'Enter a path' }).click();
  await input.fill(folder);
  await p.getByRole('button', { name: 'Open folder', exact: true }).click();
  await p
    .frameLocator('#application-frame')
    .getByRole('button', { name: 'Ready' })
    .waitFor({ timeout: 180000 });
}
async function lease(marker) {
  return wait(async () => {
    for (const e of await readdir(leases, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory() || !/^[a-f0-9-]{36}$/.test(e.name)) continue;
      const dir = path.join(leases, e.name);
      if (
        await stat(path.join(dir, 'source', marker)).then(
          () => true,
          () => false,
        )
      )
        return { id: e.name, dir };
    }
  });
}
async function inventory(p, id) {
  const args = ['--filter', 'label=org.tracecode.session=' + id];
  return Promise.all(
    [
      ['ps', '-aq'],
      ['network', 'ls', '-q'],
      ['volume', 'ls', '-q'],
      ['image', 'ls', '-q'],
    ].map(async (pre) => (await call(p, [...pre, ...args])).toString().trim()),
  );
}
async function gone(p, l) {
  await wait(() =>
    stat(l.dir).then(
      () => false,
      (e) => e.code === 'ENOENT',
    ),
  );
  assert.ok((await inventory(p, l.id)).every((x) => !x));
}
async function close(w, force = false) {
  if (w.app.exitCode === null && w.app.signalCode === null) {
    if (force) w.app.kill(posix ? 'SIGKILL' : 'SIGTERM');
    else if (posix) w.app.kill('SIGTERM');
    else {
      const result = await exec(
        'powershell.exe',
        ['-NoProfile', '-Command', '(Get-Process -Id ' + w.app.pid + ').CloseMainWindow()'],
        { windowsHide: true, timeout: 10000 },
      );
      if (!/True/i.test(result.stdout)) throw Error('The native test window did not accept WM_CLOSE.');
    }
    await wait(() => w.app.exitCode !== null || w.app.signalCode !== null, 55000);
  }
  if (w.browser?.isConnected()) await Promise.race([w.browser.close().catch(() => {}), pause(2500)]);
}
try {
  for (const dir of [temp, live, other]) await mkdir(dir);
  await writeFile(path.join(live, 'package.json'), '{"scripts":{"start":"node server.js"}}');
  await writeFile(
    path.join(live, 'server.js'),
    "require('node:http').createServer((q,r)=>{r.setHeader('content-type','text/html');r.end('<button>Ready</button>')}).listen(0,'127.0.0.1');",
  );
  await writeFile(path.join(other, 'index.html'), '<button>Ready</button>');
  const p = await detectEngine({ wake: true });
  const keeper = await launch('keeper');
  await open(keeper, other);
  const keep = await lease('index.html');
  let w = await launch('subject');
  await open(w, live);
  let own = await lease('server.js');
  assert.ok((await inventory(p, own.id))[0]);
  await w.page.getByRole('button', { name: 'Change folder', exact: true }).click();
  await w.page.getByRole('button', { name: 'Close project', exact: true }).click();
  await gone(p, own);
  assert.ok(await stat(keep.dir));
  console.log('Close project released its files and engine objects while another window stayed live.');
  await open(w, live);
  own = await lease('server.js');
  console.log('Closing the second live desktop preview.');
  await close(w);
  await gone(p, own);
  assert.ok(await stat(keep.dir));
  console.log('Closing the native window released the live sandbox.');
  w = await launch('subject');
  await open(w, live);
  own = await lease('server.js');
  await close(w, true);
  w = await launch('subject');
  await gone(p, own);
  assert.ok(await stat(keep.dir));
  await keeper.page.frameLocator('#application-frame').getByRole('button', { name: 'Ready' }).waitFor();
  assert.match(await readFile(path.join(live, 'server.js'), 'utf8'), /createServer/);
  console.log(
    'After forced termination, reopening at the chooser recovered the abandoned sandbox and preserved the other live window.',
  );
} finally {
  for (const w of windows.reverse()) {
    try {
      await close(w);
    } catch {
      if (w.app.exitCode === null && w.app.signalCode === null) w.app.kill();
    }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
