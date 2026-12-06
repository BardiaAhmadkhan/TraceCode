import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject } from '../lib/studio/planner.js';
import { workspaceTar } from '../lib/studio/archive.js';
import { readPlan, answerReadPlan } from '../lib/coding/read-command.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import {
  sandboxCapacity,
  prepareLaunchDependencies,
  runtimePlan,
} from '../lib/reasoning/runtime-plan.js';
const exec = promisify(execFile);
async function folder(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-launch-proof-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  for (const [name, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(
      path.join(root, name),
      typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value),
    );
  }
  return root;
}
async function analyze(t, files) {
  const origin = await folder(t, files),
    snapshot = await snapshotProject(origin);
  t.after(() => snapshot.close());
  return { origin, snapshot, targets: await planProject(snapshot) };
}
function workspace(overrides = {}) {
  const m = (name, extra) => ({ name, version: '1.0.0', ...extra });
  const graph = {
    '': {},
    'apps/desk': {},
    'node_modules/@sample/tables': { link: true, resolved: 'packages/tables' },
    'node_modules/@sample/format': { link: true, resolved: 'packages/format' },
    'node_modules/@sample/unused': { link: true, resolved: 'packages/unused' },
    'node_modules/toolkit': {
      version: '1.0.0',
      dependencies: { kernel: '1', adapter: '1' },
      optionalDependencies: { adapter: '1' },
    },
    'node_modules/kernel': { version: '1.0.0', engines: { node: '>=22.10' } },
    'node_modules/adapter': { version: '1.0.0', optional: true, engines: { node: '>=88' } },
    'node_modules/unreachable': { version: '1.0.0', engines: { node: '>=99' } },
  };
  return {
    'package.json': m('orbit-research', {
      private: true,
      workspaces: ['apps/*', 'packages/*', '!packages/independent'],
    }),
    'package-lock.json': { lockfileVersion: 3, packages: graph },
    'apps/desk/package.json': m('desk', {
      scripts: { start: 'node server.cjs' },
      dependencies: { '@sample/tables': '*', toolkit: '1' },
      devDependencies: { '@sample/unused': '*' },
    }),
    'apps/desk/server.cjs': "const {value}=require('@sample/tables');console.log(value);",
    'packages/tables/package.json': m('@sample/tables', {
      source: 'src.cjs',
      exports: { '.': { require: './dist/index.cjs' } },
      scripts: { build: 'node build.cjs' },
      dependencies: { '@sample/format': '*' },
    }),
    'packages/tables/src.cjs': "module.exports=require('@sample/format');",
    'packages/format/package.json': m('@sample/format', {
      main: './dist/index.cjs',
      scripts: { build: 'node build.cjs' },
    }),
    'packages/unused/package.json': m('@sample/unused', {
      main: './dist/index.cjs',
      scripts: { build: 'node build.cjs' },
    }),
    'packages/independent/package.json': m('separate', { scripts: { start: 'node index.cjs' } }),
    'packages/independent/index.cjs': 'console.log(21);',
    'packages/independent/package-lock.json': { lockfileVersion: 3, packages: {} },
    ...overrides,
  };
}
test('only imported missing workspace outputs build, in dependency order with the correct install root', async (t) => {
  const { snapshot, targets } = await analyze(t, workspace());
  const app = targets.find((t) => t.dir === 'apps/desk'),
    other = targets.find((t) => t.dir === 'packages/independent');
  assert.equal(app.blocked, undefined);
  assert.equal(app.installDir, '');
  assert.equal(other.installDir, 'packages/independent');
  assert.equal(app.packageGraph.lockedPackages, 2);
  assert.ok(app.runtime.ranges.some((r) => r.includes('22.10')));
  assert.deepEqual(
    app.prerequisites.map((p) => [p.dir, p.evidence]),
    [
      ['packages/format', 'packages/tables/src.cjs'],
      ['packages/tables', 'apps/desk/server.cjs'],
    ],
  );
  const real = [];
  await prepareLaunchDependencies(app, async (argv, dir, build) => {
    const cwd = path.join(snapshot.root, dir.slice('/work'.length));
    if (!build) return (await exec(process.execPath, argv.slice(1), { cwd })).stdout;
    real.push(dir);
    await mkdir(path.join(cwd, 'dist'), { recursive: true });
    await writeFile(path.join(cwd, 'dist/index.cjs'), 'exports.value=42;');
  });
  assert.deepEqual(real, ['/work/packages/format', '/work/packages/tables']);
  await prepareLaunchDependencies(app, async (argv, dir, build) => {
    assert.ok(!build, 'Existing generated outputs must survive lifecycle preparation.');
    return (
      await exec(process.execPath, argv.slice(1), { cwd: path.join(snapshot.root, dir.slice(5)) })
    ).stdout;
  });
  assert.equal(
    runtimePlan(app, null, snapshot).steps.filter((s) => s.phase === 'build prerequisite').length,
    2,
  );
});
test('preparation preserves authored hooks, existing outputs, runtime choices and startup without a build', async (t) => {
  const f = workspace();
  f['apps/desk/package.json'].scripts.prestart = 'node prepare.cjs';
  f['apps/desk/prepare.cjs'] = 'console.log(1)';
  f['.nvmrc'] = '20.19.0';
  const { targets } = await analyze(t, f),
    app = targets.find((t) => t.dir === 'apps/desk');
  assert.equal(app.blocked, undefined);
  assert.equal(app.runtime.value, '20.19.0');
  assert.match(app.notes.join(' '), /conflicting package engine/);
  assert.deepEqual(app.prerequisites, []);
  const files = workspace({ 'packages/format/dist/index.cjs': 'exports.value=1;' });
  const next = await analyze(t, files);
  assert.deepEqual(
    next.targets.find((t) => t.dir === 'apps/desk').prerequisites.map((s) => s.dir),
    ['packages/tables'],
  );
});
test('production entry evidence follows script aliases and literal configs; dynamic/prebuilt and dev paths stay authored', async (t) => {
  const files = {
    'package.json': {
      name: 'forecast',
      scripts: {
        start: 'npm run serve:release',
        'serve:release': 'next start -p 4123',
        build: 'next build',
      },
      dependencies: { next: '16' },
    },
    'next.config.ts': "const cfg={distDir:'bundle'}; export default cfg;",
    'other/package.json': {
      name: 'monitor',
      scripts: { preview: 'vite preview', build: 'vite build' },
      dependencies: { vite: '7' },
    },
    'other/vite.config.mjs': "export default {build:{outDir:'publish'}};",
    'draft/package.json': {
      name: 'draft',
      scripts: { dev: 'next dev', build: 'next build' },
      dependencies: { next: '16' },
    },
    'dynamic/package.json': {
      name: 'dynamic',
      scripts: { start: 'next start', build: 'next build' },
      dependencies: { next: '16' },
    },
    'dynamic/next.config.js': 'module.exports=makeConfig();',
    'stored/package.json': {
      name: 'stored',
      scripts: { preview: 'vite preview', build: 'vite build' },
      dependencies: { vite: '7' },
    },
    'stored/dist/index.html': 'ok',
  };
  const { targets } = await analyze(t, files);
  const at = (d) => targets.find((t) => t.dir === d && t.adapter === 'oci');
  assert.equal(at('').port, 4123);
  assert.deepEqual(at('').run, ['npm', 'run', 'start']);
  assert.deepEqual(at('').prerequisites[0].outputs, ['bundle/BUILD_ID']);
  assert.deepEqual(at('other').prerequisites[0].outputs, ['publish']);
  assert.ok(at('other').prerequisites[0].directoryOutput);
  for (const dir of ['draft', 'dynamic', 'stored']) assert.deepEqual(at(dir).prerequisites, []);
});
test('Windows, macOS and Linux read commands resolve only protected project-relative data', async () => {
  const text = '{"name":"dock","scripts":{"dev":"node app.js"}}';
  const io = {
    cwd: 'apps/web',
    read: (file) => {
      assert.equal(file, 'apps/web/package.json');
      return text;
    },
    list: async () => ['package.json'],
    runtime: () => ({ status: 'planned', entry: 'package.json' }),
  };
  for (const argv of [
    ['cat', 'package.json'],
    ['/bin/zsh', '-c', 'cat package.json'],
    [
      'pwsh',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-Content -Raw -LiteralPath '.\\package.json'",
    ],
    ['powershell.exe', '-Command', 'Get-Content -LiteralPath ".\\package.json"'],
    ['cmd.exe', '/d', '/c', 'type ".\\package.json"'],
  ])
    assert.equal((await answerReadPlan(readPlan(argv, io.cwd), io)).output, text);
  for (const argv of [
    ['npm', 'pkg', 'get', 'scripts.dev'],
    ['npm.cmd', 'pkg', 'get', 'scripts.dev'],
  ])
    assert.equal(JSON.parse((await answerReadPlan(readPlan(argv, io.cwd), io)).output), 'node app.js');
  assert.deepEqual(
    JSON.parse((await answerReadPlan(readPlan(['tracecode', 'plan', '--json']), io)).output),
    { status: 'planned', entry: 'package.json' },
  );
  for (const argv of [
    ['pwsh', '-Command', 'Get-Content -Path *.json'],
    ['cmd', '/d', '/c', 'type C:\\settings.json'],
    ['npm', 'pkg', 'set', 'name=other'],
    ['zsh', '-c', 'npm run build'],
    ['pwsh', '-Command', 'Get-Content -LiteralPath package.json; Write-Output done'],
  ])
    assert.equal(readPlan(argv), null);
});
test('workspace plan observation stays read-only and reports captured versus observed evidence', async (t) => {
  const { snapshot, targets } = await analyze(t, workspace());
  const project = {
    snapshot,
    targets,
    run: {
      target: targets.find((t) => t.dir === 'apps/desk'),
      status: 'running',
      resolved: { entryStatus: 200, version: 'v24.12.0' },
    },
  };
  const desk = new ChatWorkspace({ project, readOnly: true });
  t.after(() => desk.close());
  const result = await desk.invoke('inspect_tools', { plan: true });
  const report = JSON.parse(result.output);
  assert.equal(report.packages.lockedPackages, 2);
  assert.equal(report.observed.httpStatus, 200);
  assert.equal(result.workingCopy, 'read-only');
  assert.equal(desk.copies.size, 0);
});
test('the archive streams large assets in bounded chunks, verifies contents and releases the capture', async (t) => {
  const data = Buffer.alloc(3 * 1024 * 1024 + 13, 0x71);
  const root = await folder(t, { 'payload.bin': data }),
    snap = await snapshotProject(root, { stable: true });
  try {
    assert.equal(snap.files.get('payload.bin').hash, createHash('sha256').update(data).digest('hex'));
    let max = 0;
    for await (const b of workspaceTar(snap, { verifyContents: true }, '', false))
      max = Math.max(max, b.length);
    assert.ok(max <= 256 * 1024);
    await writeFile(path.join(snap.root, 'payload.bin'), Buffer.alloc(data.length));
    await assert.rejects(async () => {
      for await (const _ of workspaceTar(snap, { verifyContents: true }, '', false)) {
      }
    }, /no longer matches/);
  } finally {
    await snap.close();
  }
  await assert.rejects(access(snap.parent), { code: 'ENOENT' });
});
test('small runs keep their original limits; large application and command copies get finite independent budgets', () => {
  const small = { total: 1024, files: new Map() },
    t = { install: [] };
  assert.equal(sandboxCapacity(small, t).memoryMiB, 1400);
  assert.equal(sandboxCapacity(small, t, true).workMiB, 384);
  const big = { ...small, total: 832 * 1048576 };
  const app = sandboxCapacity(big, { install: [['npm', 'ci']], packageGraph: { lockedPackages: 850 } });
  assert.ok(app.workMiB > 1800 && app.memoryMiB <= 6144);
  assert.equal(app.readyMs, 120000);
  const command = sandboxCapacity(big, null, true);
  assert.ok(command.workMiB > 832 && command.memoryMiB < app.memoryMiB);
});

test('shared imports build once with shortest evidence and an unrelated branch survives a cycle', async (t) => {
  const files = workspace(),
    m = files['apps/desk/package.json'];
  m.dependencies['@sample/format'] = '*';
  m.dependencies['@sample/unused'] = '*';
  files['apps/desk/server.cjs'] += "\nrequire('@sample/format');require('@sample/unused');";
  const { targets } = await analyze(t, files),
    app = targets.find((t) => t.dir === 'apps/desk');
  const leaf = app.prerequisites.find((p) => p.dir === 'packages/format');
  assert.deepEqual(leaf.path, [{ file: 'apps/desk/server.cjs', package: '@sample/format' }]);
  assert.equal(app.prerequisites.filter((p) => p.dir === 'packages/format').length, 1);
  assert.ok(
    app.prerequisites.findIndex((p) => p.dir === 'packages/format') <
      app.prerequisites.findIndex((p) => p.dir === 'packages/tables'),
  );
  files['packages/format/package.json'].source = 'src.cjs';
  files['packages/format/package.json'].dependencies = { '@sample/tables': '*' };
  files['packages/format/src.cjs'] = "require('@sample/tables')";
  const cyclic = (await analyze(t, files)).targets.find((t) => t.dir === 'apps/desk');
  assert.match(cyclic.notes.join(' '), /cycle with missing entries/);
  assert.deepEqual(
    cyclic.prerequisites.map((p) => p.dir),
    ['packages/unused'],
  );
});
test('literal CommonJS and ESM imports select their own conditional and wildcard export paths', async (t) => {
  const files = workspace();
  files['packages/tables/package.json'].exports = {
    '.': { import: './dist/esm.mjs', require: './dist/cjs.cjs' },
    './parts/*': { import: './dist/esm/*.mjs', require: './dist/cjs/*.cjs' },
  };
  files['packages/tables/dist/esm.mjs'] = 'export default 1;';
  files['apps/desk/server.cjs'] += "\nvoid import('./view.mjs');";
  files['apps/desk/view.mjs'] = "import value from '@sample/tables/parts/almanac';";
  const { targets } = await analyze(t, files),
    item = targets
      .find((t) => t.dir === 'apps/desk')
      .prerequisites.find((s) => s.dir === 'packages/tables');
  assert.deepEqual(item.outputs.sort(), ['dist/cjs.cjs', 'dist/esm/almanac.mjs']);
  assert.equal(item.alternatives.length, 2);
});
test('large hoisted lock closures keep unrelated interpreter pins and optional packages out of the plan', async (t) => {
  const files = workspace(),
    graph = files['package-lock.json'].packages;
  graph['node_modules/kernel'].dependencies = { 'block-0': '1.0.0' };
  for (let i = 0; i < 1500; i++)
    graph['node_modules/block-' + i] = {
      version: '1.0.0',
      ...(i < 1499
        ? { dependencies: { ['block-' + (i + 1)]: '1.0.0' } }
        : { engines: { node: '>=24' } }),
    };
  graph['node_modules/unreachable'].engines.node = '>500';
  const app = (await analyze(t, files)).targets.find((t) => t.dir === 'apps/desk');
  assert.equal(app.packageGraph.lockedPackages, 1502);
  assert.equal(app.runtime.value, '24.12.0');
  assert.equal(app.packageGraph.coverage, 'locked graph');
  assert.equal(
    app.runtime.requirements.some((r) => r.file.includes('unreachable')),
    false,
  );
});

test('an independent script in a workspace root adds no installation or build', async (t) => {
  const { targets } = await analyze(t, {
    'package.json': { name: 'report', workspaces: ['apps/*'], scripts: { start: 'node report.cjs' } },
    'report.cjs': "console.log('report')",
    'apps/lab/package.json': { name: 'lab', dependencies: { unrelated: '1' } },
  });
  const app = targets.find((t) => t.dir === '' && t.adapter === 'oci');
  assert.deepEqual(app.install, []);
  assert.deepEqual(app.prerequisites, []);
  assert.deepEqual(app.run, ['npm', 'run', 'start']);
});

test('large binary files stay outside text evidence and UTF-8 split across chunks remains valid', async (t) => {
  const source = Buffer.alloc(2 * 1024 * 1024 + 12, 65);
  Buffer.from('😀').copy(source, 256 * 1024 - 1);
  const binary = Buffer.from(source);
  binary[binary.length - 1] = 0;
  const invalid = Buffer.from(source);
  invalid[invalid.length - 1] = 0xe2;
  const root = await folder(t, { 'source.txt': source, 'media.bin': binary, 'invalid.txt': invalid });
  const snapshot = await snapshotProject(root);
  try {
    assert(snapshot.sourceStamps.has('source.txt'));
    assert(!snapshot.sourceStamps.has('media.bin'));
    assert(!snapshot.sourceStamps.has('invalid.txt'));
    assert.equal(snapshot.files.size, 3);
  } finally {
    await snapshot.close();
  }
});

test('Node preparation follows relative imports from the launch entry and leaves dormant tools alone', async (t) => {
  const files = workspace();
  files['apps/desk/server.cjs'] = "require('./routes/check')";
  files['apps/desk/routes/check.js'] = "require('@sample/tables')";
  files['apps/desk/troubleshoot.cjs'] = "require('@sample/unused')";
  files['packages/tables/package.json'].dependencies['@sample/unused'] = '*';
  files['packages/tables/dormant.cjs'] = "require('@sample/unused')";
  const app = (await analyze(t, files)).targets.find((t) => t.dir === 'apps/desk');
  assert.deepEqual(
    app.prerequisites.map((p) => p.dir),
    ['packages/format', 'packages/tables'],
  );
  assert.equal(app.prerequisites.at(-1).evidence, 'apps/desk/routes/check.js');
  files['apps/desk/package.json'].scripts.start = 'echo ready';
  const standalone = (await analyze(t, files)).targets.find((t) => t.dir === 'apps/desk');
  assert.deepEqual(standalone.prerequisites, []);
});
