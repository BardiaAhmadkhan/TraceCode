import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DesktopSetup } from '../lib/installation/setup.js';
import { startWorkbench } from '../lib/server.js';

async function fixture(t, options) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tracecode-install-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const create = () => new DesktopSetup(dir, { packaged: true, ...options });
  return { setup: create(), create };
}
async function finished(setup) {
  await setup.active;
  return setup.view();
}
for (const platform of ['darwin', 'linux', 'win32'])
  test(
    platform + ' installs only missing tools and verifies them before recording readiness',
    async (t) => {
      const ready = new Set(['media']);
      const calls = [];
      const { setup, create } = await fixture(t, {
        platform,
        inspect: async (id) => {
          if (!ready.has(id)) throw Error('missing');
        },
        install: async (ids, progress) => {
          calls.push(ids);
          progress('scanner', 'Downloading');
          await wait(10);
          for (const id of ids) ready.add(id);
        },
      });
      assert.equal((await setup.view()).firstRun, true);
      await setup.act('check');
      assert.equal((await finished(setup)).phase, 'needs-setup');
      await Promise.all([setup.act('install'), setup.act('install')]);
      const result = await finished(setup);
      assert.equal(result.phase, 'ready');
      assert.deepEqual(calls, [['sandbox', 'scanner']]);
      assert.equal((await create().view()).firstRun, false);
      await setup.act('install');
      await finished(setup);
      assert.equal(calls.length, 1);
    },
  );
test('partial installation resumes from measured state after a restart', async (t) => {
  const ready = new Set(['media']);
  const calls = [];
  const { setup, create } = await fixture(t, {
    inspect: async (id) => {
      if (!ready.has(id)) throw Error();
    },
    install: async (ids) => {
      calls.push(ids);
      if (calls.length === 1) {
        ready.add('sandbox');
        throw Error('Restart and continue.');
      }
      ready.add('scanner');
    },
  });
  await setup.act('install');
  const partial = await finished(setup);
  assert.equal(partial.firstRun, true);
  assert.equal(partial.notice, 'Restart and continue.');
  const resumed = create();
  await resumed.act('install');
  assert.equal((await finished(resumed)).phase, 'ready');
  assert.deepEqual(calls, [['sandbox', 'scanner'], ['scanner']]);
});
test('defer is durable, failed checks never report success, and portable startup remains optional', async (t) => {
  const { setup, create } = await fixture(t, {
    packaged: false,
    inspect: async () => {
      throw Error();
    },
    install: async () => {},
  });
  assert.equal((await setup.view()).firstRun, false);
  await setup.act('later');
  const manual = create();
  await manual.act('install');
  const result = await finished(manual);
  assert.equal(result.phase, 'needs-setup');
  assert.ok(result.steps.every((x) => x.status === 'needed'));
  await assert.rejects(manual.act('unknown'));
});
test('only a same-origin desktop request can start a fixed setup action', async (t) => {
  let ran = 0;
  const key = 'a'.repeat(64);
  const mock = {
    view: async () => ({ phase: 'idle' }),
    act: async (action) => {
      ran++;
      return { action };
    },
  };
  const root = path.resolve(import.meta.dirname, '..');
  const app = await startWorkbench({
    root,
    db: ':memory:',
    port: 0,
    studioHome: true,
    desktop: { key, installation: mock },
  });
  t.after(() => app.close());
  const url = app.origin + '/studio-api/desktop-setup';
  const headers = {
    'x-tracecode-desktop': key,
    'x-tracecode-studio': '1',
    'content-type': 'application/json',
    origin: app.origin,
  };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { headers })).status, 200);
  const send = (h, body) => fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
  assert.equal(
    (await send({ ...headers, origin: 'http://other.localhost' }, { action: 'install' })).status,
    403,
  );
  assert.equal((await send(headers, { action: 'install', args: ['extra'] })).status, 400);
  assert.equal((await send(headers, { action: 'run' })).status, 400);
  assert.equal((await send(headers, { action: 'install' })).status, 200);
  assert.equal(ran, 1);
});

import { createSetupPlatform } from '../lib/installation/platform.js';
const signal = new AbortController().signal;
test('Windows enables WSL through its own approval and returns an actionable restart before private runner setup', async () => {
  const calls = [];
  const { provision } = createSetupPlatform({
    system: 'win32',
    run: async (exe, args) => {
      calls.push({ exe, args });
      if (args.includes('--status')) throw Error('WSL missing');
      if (args.some((x) => x.includes('Start-Process'))) return '3010\n';
      throw Error('Unexpected command');
    },
  });
  await assert.rejects(
    provision(['sandbox'], () => {}, signal, ''),
    /Restart Windows/,
  );
  assert.equal(calls.length, 2);
  assert.match(calls[1].args.at(-1), /--no-distribution/);
  assert.match(calls[1].args.at(-1), /RunAs/);
});
test('Linux authorization refusal does not retry or start a privileged daemon', async () => {
  const calls = [];
  const { provision } = createSetupPlatform({
    system: 'linux',
    exists: () => true,
    run: async (exe, args) => {
      if (exe.endsWith('dpkg-query')) return 'unknown';
      calls.push([exe, args]);
      throw Object.assign(Error('Cancelled'), { code: 126 });
    },
  });
  await assert.rejects(
    provision(['media'], () => {}, signal, ''),
    /Cancelled/,
  );
  assert.deepEqual(calls, [
    ['/usr/bin/pkexec', ['/usr/bin/apt-get', '-y', '--no-remove', 'install', 'ffmpeg']],
  ]);
});
test('Linux refreshes stale indexes once and uses the same package plan on retry', async () => {
  const calls = [];
  let retry = false;
  const { provision } = createSetupPlatform({
    system: 'linux',
    exists: () => true,
    run: async (exe, args) => {
      if (exe.endsWith('dpkg-query')) return 'deinstall ok config-files';
      calls.push(args);
      if (!retry) {
        retry = true;
        throw Object.assign(Error('not cached'), {
          code: 100,
          stderr: 'Unable to locate package ffmpeg',
        });
      }
      return '';
    },
  });
  await provision(['media'], () => {}, signal, '');
  assert.equal(calls.length, 3);
  assert.equal(calls[1].at(-1), 'update');
  assert.deepEqual(calls[0], calls[2]);
});
test('Mac reuses Docker Desktop when its engine becomes available without requesting a package manager', async () => {
  const calls = [];
  const { provision } = createSetupPlatform({
    system: 'darwin',
    exists: (p) => p === '/Applications/Docker.app',
    engine: async () => ({ key: 'docker-desktop' }),
    run: async (file, args) => {
      calls.push([file, args]);
      return '';
    },
  });
  await provision(['sandbox'], () => {}, signal, '');
  assert.deepEqual(calls, [['/usr/bin/open', ['-g', '-a', '/Applications/Docker.app']]]);
});
test('Mac opens the Apple tools dialog and waits before trying package installation', async () => {
  const calls = [];
  const { provision } = createSetupPlatform({
    system: 'darwin',
    exists: () => false,
    run: async (file, args) => {
      calls.push([file, args]);
      if (args[0] === '-p') throw Error('absent');
      return '';
    },
  });
  await assert.rejects(
    provision(['scanner'], () => {}, signal, ''),
    /Command Line Tools/,
  );
  assert.deepEqual(
    calls.map((x) => x[1][0]),
    ['-p', '--install'],
  );
});
test('a recent healthy check is reused during setup, and manual recheck observes a tool going away', async (t) => {
  let available = true;
  const probes = { media: 0, scanner: 0, sandbox: 0 };
  const { setup } = await fixture(t, {
    inspect: async (id) => {
      probes[id]++;
      if (id === 'sandbox' && !available) throw Error('offline');
    },
    install: async () => {},
  });
  await setup.act('check');
  await finished(setup);
  await setup.act('install');
  await finished(setup);
  assert.deepEqual(probes, { media: 1, scanner: 1, sandbox: 1 });
  available = false;
  await setup.act('check');
  assert.equal((await finished(setup)).phase, 'needs-setup');
});
