// Offline qualification. Every executable project input is authored below in a new temp folder.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { workspaceTar } from '../lib/studio/archive.js';
import { command } from '../lib/studio/process.js';
import { planProject } from '../lib/studio/planner.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { prepareLaunchDependencies } from '../lib/reasoning/runtime-plan.js';
import { Studio } from '../lib/studio/manager.js';
import { readPlan, answerReadPlan } from '../lib/coding/read-command.js';

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-launch-qualification-'));
const root = path.join(scratch, 'authored'),
  stage = path.join(scratch, 'stage'),
  home = path.join(scratch, 'home');
const result = { host: process.platform + '-' + process.arch, runtime: process.version };
const env = {
  PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  TMP: home,
  TEMP: home,
  TMPDIR: home,
  NPM_CONFIG_CACHE: path.join(home, 'npm-cache'),
  NPM_CONFIG_USERCONFIG: path.join(home, 'unconfigured'),
  NPM_CONFIG_GLOBALCONFIG: path.join(home, 'global'),
  NPM_CONFIG_OFFLINE: 'true',
  NPM_CONFIG_UPDATE_NOTIFIER: 'false',
};
if (process.platform === 'win32')
  Object.assign(env, {
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    APPDATA: home,
    LOCALAPPDATA: home,
  });
async function put(folder, file, data) {
  await fs.mkdir(path.dirname(path.join(folder, file)), { recursive: true });
  await fs.writeFile(path.join(folder, file), typeof data === 'string' ? data : JSON.stringify(data));
}
async function cli(exe, args, cwd, extra = {}) {
  return command(exe, args, { cwd, env, timeout: 60000, ...extra });
}
const npm = [
  process.env.npm_execpath,
  process.platform === 'win32' &&
    path.join(process.env.ProgramFiles, 'nodejs/node_modules/npm/bin/npm-cli.js'),
  path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
  '/usr/share/nodejs/npm/bin/npm-cli.js',
  '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js',
].find((p) => p && existsSync(p));
const m = (name, fields) => ({ name, version: '1.0.0', ...fields });
const generated = (expression) =>
  "const fs=require('node:fs'); fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.cjs','module.exports='+JSON.stringify(" +
  expression +
  '));';
async function shellContracts() {
  await put(home, 'sample file.txt', 'first\nsecond\nthird\n');
  await put(home, 'sample-simple.txt', 'first\nsecond\nthird\n');
  const commands =
    process.platform === 'win32'
      ? [
          [
            'powershell.exe',
            '-NoProfile',
            '-Command',
            "Get-Content -LiteralPath '.\\sample file.txt' -Tail 2",
          ],
          ['cmd.exe', '/d', '/c', 'type sample-simple.txt'],
        ]
      : [['/bin/sh', '-c', "tail -n 2 'sample file.txt'"]];
  if (process.platform === 'darwin') commands.push(['/bin/zsh', '-c', "cat 'sample file.txt'"]);
  for (const argv of commands) {
    const actual = await cli(argv[0], argv.slice(1), home, { windowsVerbatimArguments: false });
    const compiled = readPlan(argv);
    assert(compiled, argv[0] + ' fixture must compile');
    const expected = await answerReadPlan(compiled, {
      cwd: '',
      read: (f) => {
        assert(['sample file.txt', 'sample-simple.txt'].includes(f));
        return 'first\nsecond\nthird\n';
      },
    });
    assert.equal(actual.toString().replaceAll('\r\n', '\n').trimEnd(), expected.output.trimEnd());
  }
  result.nativeShells = commands.map((argv) => argv[0]);
}
async function workspace() {
  assert(npm, 'Run via npm run test:launch-reasoning or provide npm_execpath.');
  const files = {
    'package.json': m('observatory', {
      private: true,
      workspaces: ['apps/*', 'libs/*'],
      scripts: { dev: 'npm run start --workspace=@lab/http' },
    }),
    'apps/desk/package.json': m('@lab/http', {
      scripts: { start: 'node server.cjs' },
      dependencies: { '@lab/projection': '1.0.0' },
    }),
    'apps/desk/server.cjs':
      "const fs=require('node:fs'),http=require('node:http'),answer=require('@lab/projection'); const server=http.createServer((q,r)=>{r.end(String(answer)); if(process.env.FIXTURE_CLOSE==='1'&&q.method==='GET')server.close();});server.listen(Number(process.env.PORT||3000),'127.0.0.1',()=>{if(process.env.FIXTURE_CLOSE==='1')fs.writeFileSync('.proof-port',String(server.address().port));});if(process.env.FIXTURE_CLOSE==='1')setTimeout(()=>server.close(),25000).unref();",
    'libs/projection/package.json': m('@lab/projection', {
      main: 'dist/index.cjs',
      scripts: { build: 'node build.cjs' },
      dependencies: { '@lab/units': '1.0.0' },
    }),
    'libs/projection/build.cjs': generated("require('@lab/units')+2"),
    'libs/units/package.json': m('@lab/units', {
      main: 'dist/index.cjs',
      scripts: { build: 'node build.cjs' },
    }),
    'libs/units/build.cjs': generated('40'),
    'libs/unused/package.json': m('@lab/unused', {
      main: 'dist/index.cjs',
      scripts: { build: 'node missing.cjs' },
    }),
    'separate/package.json': m('separate-app', { scripts: { start: 'node main.cjs' } }),
    'separate/main.cjs': "console.log('independent project')",
    'separate/package-lock.json': {
      lockfileVersion: 3,
      packages: { '': { name: 'separate-app', version: '1.0.0' } },
    },
  };
  for (const [f, data] of Object.entries(files)) await put(root, f, data);
  await cli(
    process.execPath,
    [npm, 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--offline'],
    root,
  );
  const snap = await snapshotProject(root, { stable: true });
  try {
    const targets = await planProject(snap),
      target = targets.find((t) => t.dir === '' && t.adapter === 'oci');
    assert(target);
    assert.equal(target.blocked, undefined);
    assert.equal(target.view, 'web');
    assert.deepEqual(target.run, ['npm', 'run', 'dev']);
    assert.equal(target.packageGraph.delegated.directory, 'apps/desk');
    const independent = targets.find((t) => t.dir === 'separate' && t.adapter === 'oci');
    assert.equal(independent.installDir, 'separate');
    const unpack = (manifestsOnly) =>
      cli('tar', ['-xf', '-', '-C', stage], scratch, {
        input: workspaceTar(snap, { ...target, manifestsOnly }, '', true),
      });
    await unpack(true);
    assert(!existsSync(path.join(stage, 'libs/projection/build.cjs')));
    assert(!existsSync(path.join(stage, 'separate/package.json')));
    assert.equal(
      JSON.parse(await fs.readFile(path.join(stage, 'apps/desk/package.json'), 'utf8')).scripts,
      undefined,
    );
    for (const step of target.install) {
      assert.equal(step[0], 'npm');
      await cli(process.execPath, [npm, ...step.slice(1), '--offline'], stage);
    }
    await unpack(false);
    await cli(process.execPath, [npm, ...target.offlineInstall.slice(1)], stage);
    const builds = [];
    async function execute(argv, dir, build) {
      const cwd = path.join(stage, path.posix.relative('/work', dir));
      assert(!path.relative(stage, cwd).startsWith('..'));
      if (build) builds.push(path.relative(stage, cwd).split(path.sep).join('/'));
      assert(['node', 'npm'].includes(argv[0]));
      return cli(process.execPath, [...(argv[0] === 'npm' ? [npm] : []), ...argv.slice(1)], cwd);
    }
    await prepareLaunchDependencies(target, execute);
    assert.deepEqual(builds, ['libs/units', 'libs/projection']);
    await prepareLaunchDependencies(target, execute);
    assert.equal(builds.length, 2);
    const running = cli(process.execPath, [npm, ...target.run.slice(1)], stage, {
      env: { ...env, PORT: '0', FIXTURE_CLOSE: '1' },
    }).then(
      () => ({ ok: true }),
      (error) => ({ error }),
    );
    const marker = path.join(stage, 'apps/desk/.proof-port');
    let answer;
    try {
      for (let i = 0; i < 200 && !existsSync(marker); i++) {
        const failed = await Promise.race([running, delay(75)]);
        if (failed?.error) throw failed.error;
      }
      assert(existsSync(marker), 'The declared run script did not open the test listener.');
      const port = Number(await fs.readFile(marker, 'utf8'));
      const res = await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(2500) });
      assert.equal(res.status, 200);
      answer = await res.text();
      assert.equal(answer, '42');
    } finally {
      const outcome = await running;
      if (outcome.error) throw outcome.error;
    }
    assert(!existsSync(path.join(root, 'libs/units/dist')));
    assert(!existsSync(path.join(root, 'node_modules')));
    result.npm = { builds, independentTargets: 1, answer, repeatBuilds: 0 };
    if (process.argv.includes('--oci')) {
      const studio = new Studio('http://127.0.0.1:31019');
      try {
        await studio.open(root);
        const run = studio.current.run;
        assert(run, 'No executable plan');
        await run.job;
        assert(!run.error, run.error);
        assert.equal(run.status, 'running');
        assert.equal(run.resolved.network, 'loopback only');
        const reply = await run.runner.bridge.request('GET', '/');
        assert.equal(reply.status, 200);
        assert.equal(reply.body.toString(), '42');
        result.oci = 'verified';
      } finally {
        await studio.close();
      }
    }
  } finally {
    await snap.close();
  }
  assert(!existsSync(snap.parent));
}
async function largeCapture() {
  const folder = path.join(scratch, 'survey');
  await fs.mkdir(folder);
  await cli('git', ['init', '--quiet'], folder);
  await put(folder, '.gitignore', 'cache/\nignored-with-source/\n');
  await put(folder, 'cache/scratch.txt', 'disposable');
  await put(folder, 'ignored-with-source/authored.txt', 'keep');
  await cli('git', ['add', '-f', 'ignored-with-source/authored.txt'], folder);
  const small = await snapshotProject(folder);
  try {
    assert(small.files.has('cache/scratch.txt'));
  } finally {
    await small.close();
  }
  await fs.mkdir(path.join(folder, 'assets'));
  for (let i = 0; i < 8; i++) {
    const handle = await fs.open(path.join(folder, 'assets', 'tile-' + i + '.dat'), 'wx');
    try {
      await handle.truncate(104 * 1048576);
      await handle.write(Buffer.from([i + 1]), 0, 1, 104 * 1048576 - 1);
    } finally {
      await handle.close();
    }
  }
  for (let group = 0; group < 64; group++) {
    const dir = path.join(folder, 'src', 'group-' + group);
    await fs.mkdir(dir, { recursive: true });
    await Promise.all(
      Array.from({ length: 100 }, (_, j) =>
        fs.writeFile(path.join(dir, 'unit-' + j + '.js'), 'export const reading=' + j + ';\n'),
      ),
    );
  }
  await put(folder, 'untracked-draft.txt', 'authored');
  const start = performance.now(),
    snap = await snapshotProject(folder, { stable: true }),
    captured = performance.now();
  try {
    assert.equal(snap.files.get('assets/tile-0.dat').size, 104 * 1048576);
    assert(snap.files.has('ignored-with-source/authored.txt'));
    assert(snap.files.has('untracked-draft.txt'));
    assert(!snap.files.has('cache/scratch.txt'));
    assert.equal(snap.files.size, 6411);
    let maximumChunk = 0,
      bytes = 0;
    const hash = createHash('sha256');
    for await (const chunk of workspaceTar(snap, { verifyContents: true }, '', false)) {
      maximumChunk = Math.max(maximumChunk, chunk.length);
      bytes += chunk.length;
      hash.update(chunk);
    }
    assert(maximumChunk <= 262144);
    assert(bytes >= snap.total);
    result.capture = {
      files: snap.files.size,
      sourceBytes: snap.total,
      archiveBytes: bytes,
      maximumChunk,
      archiveHash: hash.digest('hex'),
      captureMs: Math.round(captured - start),
      stageMs: Math.round(performance.now() - captured),
    };
  } finally {
    await snap.close();
  }
  assert(!existsSync(snap.parent));
  const media = path.join(scratch, 'media');
  await fs.mkdir(media);
  const data = path.join(media, 'reel.dat'),
    size = 65 * 1048576 + 7;
  const handle = await fs.open(data, 'wx');
  try {
    await handle.truncate(size);
    await handle.write(Buffer.from('A'), 0, 1, size - 1);
  } finally {
    await handle.close();
  }
  const capture = await snapshotProject(media),
    versions = new ProjectVersions(
      { snapshot: capture },
      path.join(scratch, 'history'),
      'http://127.0.0.1:31971',
    );
  try {
    assert.deepEqual((await versions.list(true)).workingVersions, [1]);
    const mutate = await fs.open(data, 'r+');
    try {
      await mutate.write(Buffer.from('B'), 0, 1, size - 1);
    } finally {
      await mutate.close();
    }
    assert.deepEqual((await versions.list(true)).workingVersions, [2]);
    const review = await versions.work('restorePlan', { version: 1 });
    assert.equal(review.count, 1);
    const restored = await versions.work('restoreApply', { token: review.token });
    assert.equal(restored.restored, 1);
    const check = await fs.open(data, 'r');
    try {
      const proof = Buffer.alloc(1);
      assert.equal((await check.stat()).size, size);
      await check.read(proof, 0, 1, size - 1);
      assert.equal(proof.toString(), 'A');
    } finally {
      await check.close();
    }
    result.restore = { bytes: size, original: 1, backup: restored.backup, restored: restored.version };
  } finally {
    await versions.close();
    await capture.close();
  }
}
try {
  await fs.mkdir(stage);
  await fs.mkdir(home);
  await shellContracts();
  await workspace();
  if (process.argv.includes('--large')) await largeCapture();
  console.log(JSON.stringify(result, null, 2));
} finally {
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
