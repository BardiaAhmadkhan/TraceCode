// Offline differential qualification. All executable inputs below are generated fixtures.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { command } from '../lib/studio/process.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject } from '../lib/studio/planner.js';
import { importInvocation, guestInvocation } from '../lib/coding/portable-command.js';
import { workspaceTar } from '../lib/studio/archive.js';
const { values } = parseArgs({
  options: { baseline: { type: 'string' }, out: { type: 'string' }, oci: { type: 'boolean' } },
});
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-shell-contracts-'));
const source = fileURLToPath(new URL('../', import.meta.url)),
  fixture = path.join(scratch, 'folder with spaces'),
  home = path.join(scratch, 'home');
const ps = (s) => ['powershell.exe', '-NoProfile', '-Command', s],
  pw = (s) => ['pwsh', '-NoProfile', '-Command', s],
  cmd = (s) => ['cmd.exe', '/d', '/c', s],
  posix = (s) => ['sh', '-c', s],
  zsh = (s) => ['/bin/zsh', '-c', s];
const cases = [
  [posix('cat value.txt'), 'ROOT', 0],
  [posix('cd apps/web && cat value.txt'), 'WEB', 0],
  [posix('test -d apps && test -f apps/web/value.txt && cat apps/web/value.txt'), 'WEB', 0],
  [posix('[ -f missing.txt ] || cat value.txt'), 'ROOT', 0],
  [posix('cd apps/web && cd .. && cat value.txt'), 'APPS', 0],
  [posix('cat missing.txt || cat value.txt'), 'ROOT', 0],
  [posix('cd absent; cat value.txt'), 'ROOT', 0],
  [posix('cd absent && cat value.txt'), '', 1],
  [zsh('cd apps/web && cat value.txt'), 'WEB', 0],
  [zsh('test -f missing.txt || cat value.txt'), 'ROOT', 0],
  [zsh('cd apps/web && grep -Fq absent value.txt || cat value.txt'), 'WEB', 0],
  [zsh('cat missing.txt 2>/dev/null | wc -l'), '0', 0],
  [ps('Get-Content -Raw -LiteralPath value.txt'), 'ROOT', 0],
  [ps("Set-Location -LiteralPath 'apps\\web'; Get-Content -LiteralPath value.txt"), 'WEB', 0],
  [
    ps('Push-Location -LiteralPath apps/web; Pop-Location; Get-Content -Raw -LiteralPath value.txt'),
    'ROOT',
    0,
  ],
  [ps('Test-Path -LiteralPath missing.txt -PathType Leaf'), 'False', 0],
  [ps('Test-Path -LiteralPath apps/web -PathType Container'), 'True', 0],
  [
    ps(
      'Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json | Select-Object -ExpandProperty NAME',
    ),
    'harbor',
    0,
  ],
  [
    ps(
      'Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json | Select-Object -ExpandProperty settings | Select-Object -ExpandProperty enabled',
    ),
    'True',
    0,
  ],
  [ps('Get-Content -LiteralPath rows.txt | Select-Object -Last 2 | Select-Object -First 1'), 'two', 0],
  [ps('Set-Location -LiteralPath absent -ErrorAction Stop; Get-Content -LiteralPath value.txt'), '', 1],
  [pw('Set-Location -LiteralPath apps/web && Get-Content -LiteralPath value.txt'), 'WEB', 0],
  [pw('Test-Path -LiteralPath absent && Get-Content -LiteralPath value.txt'), 'False\nROOT', 0],
  [pw('Set-Location -LiteralPath absent || Get-Content -LiteralPath value.txt'), 'ROOT', 0],
  [cmd('type value.txt'), 'ROOT', 0],
  [cmd('cd /d apps\\web && type value.txt'), 'WEB', 0],
  [cmd('pushd apps\\web && popd && type value.txt'), 'ROOT', 0],
  [cmd('if exist apps\\web\\value.txt type value.txt'), 'ROOT', 0],
  [cmd('if not exist missing.txt type value.txt'), 'ROOT', 0],
  [cmd('if exist missing.txt type value.txt'), '', 0],
  [cmd('cd absent && type value.txt'), '', 1],
  [cmd('popd'), '', 1],
];
const unsafe = [
  ps('Get-Content -LiteralPath value.txt; vendor-task'),
  cmd('type value.txt & vendor-task'),
  posix('cat value.txt | vendor-task'),
  zsh('cat value.txt > result.txt'),
  ps('Get-Content -Raw -LiteralPath package.json | Vendor-Filter'),
  cmd('cd /d C:\\unknown && type value.txt'),
  posix('cat ../outside.txt'),
  ps('Get-Content -Path *.txt'),
];
const env = {
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  TMPDIR: home,
  TEMP: home,
  TMP: home,
  LANG: 'C',
  LC_ALL: 'C',
  NPM_CONFIG_CACHE: path.join(home, 'npm-cache'),
  NPM_CONFIG_USERCONFIG: path.join(home, 'empty-npmrc'),
  NPM_CONFIG_GLOBALCONFIG: path.join(home, 'global-npmrc'),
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
const norm = (s) => s.replaceAll('\r\n', '\n').replace(/\n$/, '');
async function write(folder, name, data) {
  const dest = path.join(folder, name);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, typeof data === 'string' ? data : JSON.stringify(data));
}
async function evaluate(folder) {
  const { readPlan, answerReadPlan } = await import(
    pathToFileURL(path.join(folder, 'lib/coding/read-command.js'))
  );
  const unsupported = [],
    wrong = [];
  for (let i = 0; i < cases.length; i++) {
    const [argv, out, code] = cases[i],
      plan = readPlan(argv);
    if (!plan) {
      unsupported.push(i + 1);
      continue;
    }
    try {
      const result = await answerReadPlan(plan, {
        cwd: '',
        read: (name) => readFileSync(path.join(fixture, name), 'utf8'),
        pathType: async (name) => {
          const s = await fs.lstat(path.join(fixture, name)).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
          });
          return !s ? 'missing' : s.isDirectory() ? 'directory' : 'file';
        },
      });
      if (norm(result.output) !== out || result.exitCode !== code) wrong.push(i + 1);
    } catch {
      wrong.push(i + 1);
    }
  }
  return {
    cases: cases.length,
    automaticCorrect: cases.length - unsupported.length - wrong.length,
    unsupported,
    wrong,
    reviewedControls: unsafe.filter((a) => !readPlan(a)).length,
  };
}
async function nativeShells() {
  const results = {};
  const bash =
    process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : '/bin/sh';
  const win = process.platform === 'win32',
    pws = win ? path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : null;
  const pw7 = [
    win && path.join(process.env.ProgramFiles, 'PowerShell/7/pwsh.exe'),
    '/usr/bin/pwsh',
    '/opt/homebrew/bin/pwsh',
    '/usr/local/bin/pwsh',
  ].find((f) => f && existsSync(f));
  const shells = {
    sh: bash,
    '/bin/zsh': '/bin/zsh',
    'cmd.exe': win ? env.ComSpec : null,
    'powershell.exe': pws,
    pwsh: pw7,
  };
  for (const [name, exe] of Object.entries(shells)) {
    if (!exe || !existsSync(exe)) {
      results[name] = { status: 'unavailable' };
      continue;
    }
    const matching = cases.filter(([argv]) => argv[0] === name);
    let count = 0;
    for (const [argv, output, exitCode] of matching) {
      const body = argv.at(-1);
      let args;
      if (name === 'cmd.exe') {
        await write(fixture, 'oracle.cmd', '@echo off\r\n' + body + '\r\n');
        args = ['/d', '/c', 'oracle.cmd'];
      } else if (name === 'powershell.exe' || name === 'pwsh') {
        await write(
          fixture,
          'oracle.ps1',
          '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n' +
            body +
            '\nif ($?) { exit 0 } else { exit 1 }\n',
        );
        args = ['-NoProfile', '-NonInteractive', '-File', path.join(fixture, 'oracle.ps1')];
      } else args = ['-c', body];
      const ran = await command(exe, args, { cwd: fixture, env, collectStatus: true, timeout: 10000 });
      const stdout = norm(ran.stdout.toString()).replace(/[\r\n]+$/, '');
      assert.equal(body.endsWith('wc -l') ? stdout.trim() : stdout, output, body);
      assert.equal(ran.exitCode, exitCode, body);
      count++;
    }
    results[name] = {
      status: 'passed',
      count,
      interpreter:
        process.platform === 'win32' && name === 'sh' ? 'Git for Windows Bash' : path.basename(exe),
    };
  }
  return results;
}
async function dispatchContracts() {
  const shell =
    process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : '/bin/sh';
  if (!existsSync(shell)) return { status: 'local POSIX shell unavailable' };
  await write(
    fixture,
    'apps/web/receipt.cjs',
    "console.log(require('node:path').basename(process.cwd())+'|'+process.argv[2]);",
  );
  const actual = [];
  const original = ['/bin/sh', '-c', "cd apps/web && node receipt.cjs 'two words'"];
  const executable = ['node', 'receipt.cjs', 'two words'];
  for (const [name, expected] of [
    ['/bin/sh', 'native-shell'],
    ['tracecode-uninstalled-fixture-shell', 'portable-program'],
  ]) {
    const wrapper = { argv: [name, ...original.slice(1)], cwd: '' };
    const probe = importInvocation(wrapper);
    const receipt = (
      await command(shell, probe.slice(1), { cwd: fixture, env, input: Buffer.alloc(1024) })
    ).toString();
    const decision = guestInvocation(executable, 'apps/web', wrapper, receipt);
    assert.equal(decision.form, expected);
    const program = expected === 'native-shell' ? shell : process.execPath;
    const folder = path.join(fixture, decision.cwd);
    const bytes = await command(program, decision.argv.slice(1), {
      cwd: folder,
      env: {
        ...env,
        PATH: path.dirname(process.execPath) + path.delimiter + env.PATH,
        ...(expected === 'portable-program' && { PWD: folder }),
      },
    });
    assert.equal(norm(bytes.toString()), 'web|two words');
    actual.push(expected);
  }
  assert.throws(
    () => guestInvocation(executable, 'apps/web', { argv: original, cwd: '' }, 'unknown'),
    /verify its shell/,
  );
  return { status: 'passed', forms: actual, invalidReceiptRejected: true };
}
async function startup(kind) {
  const root = path.join(scratch, 'project-' + kind),
    stage = path.join(scratch, 'stage-' + kind);
  await fs.mkdir(stage);
  const inside = 'apps/desk/',
    file = inside + 'scripts/start.' + (kind === 'cmd' ? 'cmd' : 'ps1');
  const body =
    kind === 'cmd'
      ? 'cmd.exe /d /c "scripts\\start.cmd"'
      : 'powershell.exe -NoProfile -File scripts/start.ps1';
  const m = (name, extra) => ({ name, version: '1.0.0', private: true, ...extra });
  await write(
    root,
    'package.json',
    m('field-study', {
      workspaces: ['apps/*'],
      scripts: { start: 'npm run serve --workspace=@lab/desk' },
    }),
  );
  await write(
    root,
    inside + 'package.json',
    m('@lab/desk', {
      scripts: { preserve: 'node before.cjs', serve: body, postserve: 'node after.cjs' },
    }),
  );
  await write(root, inside + 'before.cjs', "require('node:fs').writeFileSync('before.txt','ready');");
  await write(root, inside + 'after.cjs', "require('node:fs').writeFileSync('after.txt','done');");
  const script =
    kind === 'cmd'
      ? '@echo off\r\nset "NODE_ENV=test"\r\ncd /d "%~dp0" || exit /b 1\r\nnode entry.cjs "two words"\r\n'
      : "$env:NODE_ENV='test'\nSet-Location -LiteralPath $PSScriptRoot -ErrorAction Stop\nnode entry.cjs 'two words'\n";
  await write(root, file, script);
  await write(
    root,
    inside + 'scripts/entry.cjs',
    "const fs=require('node:fs'),http=require('node:http');const server=http.createServer((q,r)=>r.end('42'));server.listen(process.env.TRACECODE_FIXTURE_SELF_CHECK?0:3000,'127.0.0.1',async()=>{if(!process.env.TRACECODE_FIXTURE_SELF_CHECK)return;try{const res=await fetch('http://127.0.0.1:'+server.address().port);fs.writeFileSync('../receipt.json',JSON.stringify({answer:await res.text(),cwd:require('node:path').basename(process.cwd()),arg:process.argv[2],event:process.env.npm_lifecycle_event,declared:process.env.npm_lifecycle_script,nodeEnv:process.env.NODE_ENV,before:fs.readFileSync('../before.txt','utf8')}));}finally{server.close();}});",
  );
  const npm = [
    process.env.npm_execpath,
    process.platform === 'win32' &&
      path.join(process.env.ProgramFiles, 'nodejs/node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    '/usr/share/nodejs/npm/bin/npm-cli.js',
    '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js',
  ].find((f) => f && existsSync(f));
  assert(npm, 'Run using npm or set npm_execpath to a local npm CLI.');
  // Restrict PATH for npm to the trusted runtime folder so the guest adapter is exercised
  // even when the Windows workstation also has the named native shell installed.
  const npmBin = env.PATH.split(path.delimiter).find(
    (d) => d && existsSync(path.join(d, process.platform === 'win32' ? 'npm.cmd' : 'npm')),
  );
  const childEnv = {
    ...env,
    TRACECODE_FIXTURE_SELF_CHECK: '1',
    PATH: [
      path.dirname(process.execPath),
      ...(npmBin ? [npmBin] : []),
      ...(process.platform === 'win32'
        ? [path.resolve(path.dirname(npm), '../../..')]
        : ['/usr/bin', '/bin']),
    ].join(path.delimiter),
  };
  async function npmRun(args, cwd) {
    return command(process.execPath, [npm, ...args], {
      cwd,
      env: childEnv,
      timeout: 45000,
      collectStatus: true,
    });
  }
  const lock = await npmRun(
    ['install', '--package-lock-only', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'],
    root,
  );
  assert.equal(lock.exitCode, 0, lock.stderr.toString());
  const snap = await snapshotProject(root, { stable: true });
  let proof;
  try {
    const targets = await planProject(snap),
      target = targets.find((t) => t.dir === '' && t.adapter === 'oci');
    assert.equal(target.view, 'web');
    assert.equal(target.startupEvidence[0].entry, inside + 'scripts/entry.cjs');
    assert.deepEqual(target.run, ['npm', 'run', 'start']);
    const unpack = (manifestsOnly) =>
      command('tar', ['-xf', '-', '-C', stage], {
        cwd: scratch,
        env,
        input: workspaceTar(snap, { ...target, manifestsOnly }),
        timeout: 30000,
      });
    await unpack(true);
    assert(!existsSync(path.join(stage, '.tracecode/portable-launch.cjs')));
    assert.equal(
      JSON.parse(await fs.readFile(path.join(stage, inside, 'package.json'))).scripts,
      undefined,
    );
    const ci = await npmRun(['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
    assert.equal(ci.exitCode, 0, ci.stderr.toString());
    await unpack(false);
    const lifecycle = await npmRun(['rebuild', '--offline'], stage);
    assert.equal(lifecycle.exitCode, 0, lifecycle.stderr.toString());
    const ran = await npmRun(target.run.slice(1), stage);
    assert.equal(ran.exitCode, 0, ran.stderr.toString());
    const receipt = JSON.parse(await fs.readFile(path.join(stage, inside, 'receipt.json')));
    assert.deepEqual(receipt, {
      answer: '42',
      cwd: 'scripts',
      arg: 'two words',
      event: 'serve',
      declared: body,
      nodeEnv: 'test',
      before: 'ready',
    });
    assert.equal(await fs.readFile(path.join(stage, inside, 'after.txt'), 'utf8'), 'done');
    assert.equal(await fs.readFile(path.join(root, file), 'utf8'), script);
    assert(!existsSync(path.join(root, inside, 'receipt.json')));
    const recordPath = path.join(
      stage,
      '.tracecode',
      'launch-' + target.portableScripts.find((r) => r.key === 'serve').id + '.json',
    );
    const bytes = await fs.readFile(recordPath);
    await fs.chmod(recordPath, 0o600);
    await fs.appendFile(recordPath, ' ');
    const outOfDate = await npmRun(target.run.slice(1), stage);
    assert.notEqual(outOfDate.exitCode, 0);
    assert.match(outOfDate.stderr.toString(), /startup record changed/);
    await fs.writeFile(recordPath, bytes);
    await write(stage, file, script + '\n');
    await fs.unlink(path.join(stage, inside, 'receipt.json'));
    const stale = await npmRun(target.run.slice(1), stage);
    assert.notEqual(stale.exitCode, 0);
    assert.match(stale.stderr.toString(), /changed after capture/);
    assert(!existsSync(path.join(stage, inside, 'receipt.json')));
    proof = {
      shell: kind,
      project: 'nested npm workspace',
      response: receipt.answer,
      bothLifecycleHooks: true,
      scriptRevisionChecked: true,
      recordDigestChecked: true,
      workingTreePreserved: true,
    };
    if (process.platform === 'win32') {
      await write(stage, file, script.replace('two words', 'native words'));
      const nativeRun = await command(process.execPath, [npm, ...target.run.slice(1)], {
        cwd: stage,
        env: {
          ...env,
          TRACECODE_FIXTURE_SELF_CHECK: '1',
          PATH: path.dirname(process.execPath) + path.delimiter + env.PATH,
        },
        timeout: 45000,
        collectStatus: true,
      });
      assert.equal(nativeRun.exitCode, 0, nativeRun.stderr.toString());
      const nativeReceipt = JSON.parse(await fs.readFile(path.join(stage, inside, 'receipt.json')));
      assert.equal(nativeReceipt.arg, 'native words');
      assert.equal(nativeReceipt.answer, '42');
      proof.nativeShellPreferred = true;
    }
    if (values.oci) {
      const { Studio } = await import('../lib/studio/manager.js');
      const studio = new Studio('http://127.0.0.1:31941');
      // The ordinary Studio environment keeps the HTTP service alive for an independent request.
      try {
        await studio.open(root);
        const run = studio.current.run;
        assert(run);
        await run.job;
        assert(!run.error, run.error);
        assert(run.resolved?.imageId);
        const http = await run.runner.bridge.request('GET', '/');
        assert.equal(http.status, 200);
        assert.equal(http.body.toString(), '42');
        proof.oci = run.status;
      } finally {
        await studio.close();
      }
    }
  } finally {
    await snap.close();
  }
  assert(!existsSync(snap.parent));
  return proof;
}
try {
  await fs.mkdir(home);
  await write(fixture, 'value.txt', 'ROOT\n');
  await write(fixture, 'apps/value.txt', 'APPS\n');
  await write(fixture, 'apps/web/value.txt', 'WEB\n');
  await write(fixture, 'rows.txt', 'one\ntwo\nthree\n');
  await write(fixture, 'package.json', { name: 'harbor', settings: { enabled: true } });
  const result = {
    host: process.platform + '-' + process.arch,
    release: JSON.parse(await fs.readFile(path.join(source, 'package.json'))).version,
    profile: 'local command contracts',
    ...(values.baseline && { baseline: await evaluate(path.resolve(values.baseline)) }),
    current: await evaluate(source),
    native: await nativeShells(),
    guestDispatchProtocol: await dispatchContracts(),
    stagedLaunches: [],
  };
  assert.equal(result.current.automaticCorrect, cases.length);
  assert.equal(result.current.reviewedControls, unsafe.length);
  for (const kind of ['powershell', 'cmd']) result.stagedLaunches.push(await startup(kind));
  if (values.out) await fs.writeFile(values.out, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally {
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
