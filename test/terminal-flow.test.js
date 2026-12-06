import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, rm, link } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { readPlan, answerReadPlan } from '../lib/coding/read-command.js';
import { portableCommand } from '../lib/coding/portable-command.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject } from '../lib/studio/planner.js';
import { commandEffects } from '../lib/coding/command-effects.js';
import { contradicts } from '../lib/coding/command-shape.js';
import { verificationPrograms } from '../lib/coding/verification-programs.js';
import { projectPathType } from '../lib/coding/terminal-location.js';
import { nativeCommandReview } from '../lib/coding/native-command-review.js';
import { terminalFlow } from '../lib/reasoning/terminal-flow.js';

const exec = promisify(execFile);
const ps = (s) => ['powershell.exe', '-NoProfile', '-Command', s];
const cmd = (s) => ['cmd.exe', '/d', '/c', s];
const sh = (s) => ['/bin/sh', '-c', s];
const zsh = (s) => ['/bin/zsh', '-c', s];
const fixture = async (t, options = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tc-terminal-transitions-'));
  await mkdir(path.join(root, 'apps/web'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'root' }));
  await writeFile(
    path.join(root, 'apps/web/package.json'),
    JSON.stringify({
      name: 'web',
      scripts: { report: 'node report.cjs' },
      extra: { Enabled: true },
      big: 1e20,
    }),
  );
  await writeFile(path.join(root, 'apps/web/rows.txt'), 'one\ntwo\nthree\n');
  await writeFile(
    path.join(root, 'apps/web/report.cjs'),
    "console.log('from child: '+process.argv.slice(2).join('|'));process.exitCode=7;",
  );
  const ctl = new AbortController(),
    events = [],
    gate = new ConsentBook(ctl.signal, (e) => events.push(e));
  const desk = new ChatWorkspace({
    project: { snapshot: { origin: root }, run: { resolved: { imageId: 'sha256:' + '4'.repeat(64) } } },
    signal: ctl.signal,
    gate,
    ...options,
  });
  t.after(async () => {
    ctl.abort();
    await desk.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, desk, gate, events };
};
async function run(desk, argv, extra = {}) {
  return desk.invoke('run_command', { argv, ...extra });
}

test('compound inspections resolve paths against the current virtual location through the normal managed entry point', async (t) => {
  const { desk, events } = await fixture(t);
  for (const [argv, out] of [
    [sh('cd apps/web && npm pkg get name'), '"web"'],
    [zsh('cd apps/web && test -f package.json && head -n 1 rows.txt'), 'one'],
    [
      ps(
        "Set-Location -LiteralPath 'apps\\web'; Get-Content -LiteralPath rows.txt | Select-Object -Last 2 | Select-Object -First 1",
      ),
      'two',
    ],
    [cmd('cd /d apps\\web && if exist rows.txt type rows.txt'), 'one\ntwo\nthree'],
    [cmd('pushd apps\\web && popd && type package.json'), '{"name":"root"}'],
    [
      ps(
        'Push-Location -LiteralPath apps/web; Pop-Location; Get-Content -Raw -LiteralPath package.json',
      ),
      '{"name":"root"}',
    ],
    [
      ps(
        'Set-Location -LiteralPath apps/web; Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json | Select -ExpandProperty EXTRA | Select-Object -ExpandProperty enabled',
      ),
      'True',
    ],
    [
      ps(
        'Test-Path -LiteralPath absent -PathType Container; Test-Path -LiteralPath apps -PathType Container',
      ),
      'False\nTrue',
    ],
    [sh('cd apps/web && cd .. && pwd'), '/work/apps'],
    [sh('test -d absent && cat missing || echo fallback'), 'fallback'],
    [cmd('if not exist absent type package.json'), '{"name":"root"}'],
  ]) {
    const r = await run(desk, argv);
    assert.equal(r.output, out, JSON.stringify(argv));
    assert.equal(r.exitCode, 0);
    assert.equal(r.workingCopy, 'read-only');
  }
  assert.equal((await run(desk, ['pwd'])).output, '/work');
  assert.equal(desk.copies.size, 0);
  assert.equal(events.length, 0);
});

test('missing inputs preserve short-circuit status while private paths, hard links and hidden branches have distinct behavior', async (t) => {
  const { desk, root } = await fixture(t);
  await writeFile(path.join(root, '.tracecodeignore'), 'private.txt\nprivate-dir\n');
  await writeFile(path.join(root, 'private.txt'), 'hidden');
  await link(path.join(root, 'private.txt'), path.join(root, 'alias.txt'));
  const fallback = await run(desk, sh('cat absent.txt || echo fallback'));
  assert.equal(fallback.output, 'fallback');
  assert.equal(fallback.exitCode, 0);
  assert.equal(fallback.diagnostics.length, 1);
  for (const [s, out, exit] of [
    ['cat absent.txt 2>/dev/null | wc -l', '0', 0],
    ['grep -F missing absent.txt || echo optional', 'optional', 0],
    ['cd absent && cat package.json', '', 1],
    ['cd absent; npm pkg get name', '"root"', 0],
  ]) {
    const r = await run(desk, sh(s));
    assert.equal(r.output, out);
    assert.equal(r.exitCode, exit);
  }
  for (const argv of [
    sh('test -f private.txt || echo fallback'),
    ps('Test-Path -LiteralPath private-dir'),
    sh('test -f alias.txt'),
    sh('cat private.txt || echo nope'),
  ])
    await assert.rejects(run(desk, argv), /private|regular/);
  await assert.rejects(run(desk, sh('cd .. && pwd')), /protected project/);
  assert.equal((await run(desk, sh('false && cat private.txt || echo skipped'))).output, 'skipped');
  assert.equal(
    (
      await run(
        desk,
        ps(
          'Set-Location -LiteralPath absent -ErrorAction Stop; Get-Content -Raw -LiteralPath package.json',
        ),
      )
    ).exitCode,
    1,
  );
  assert.equal((await run(desk, ps('Test-Path -LiteralPath absent'))).exitCode, 0);
  await assert.rejects(
    run(
      desk,
      ps(
        'Set-Location -LiteralPath apps/web; Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json | Select-Object -ExpandProperty big',
      ),
    ),
    /exact integer/,
  );
  assert.equal(projectPathType(root, 'apps/web/rows.txt'), 'file');
});

test('approved portable invocations execute literal argv in the immutable project copy, and equivalent requests share a decline', async (t) => {
  const executions = [];
  const { desk, root, gate } = await fixture(t, {
    run: async (snap, args, cwd) => {
      assert.notEqual(snap.root, snap.origin);
      assert.equal(args[0], 'node');
      assert.equal(cwd, 'apps/web');
      executions.push({ args, cwd });
      try {
        await exec(process.execPath, args.slice(1), {
          cwd: path.join(snap.root, cwd),
          windowsHide: true,
        });
        assert.fail('fixture should return 7');
      } catch (e) {
        assert.equal(e.code, 7);
        return { exitCode: 7, status: 'failed', output: e.stdout.trim(), workingCopy: 'temporary' };
      }
    },
  });
  const original = ps(
    "Set-Location -LiteralPath 'apps\\web' -ErrorAction Stop; node.exe .\\report.cjs 'two words' 'A&B'",
  );
  const offer = await run(desk, original);
  assert.equal(offer.status, 'explanation_required');
  assert.equal(executions.length, 0);
  assert.match(offer.assessment.scope, /apps\/web/);
  await writeFile(path.join(root, 'apps/web/report.cjs'), "console.log('later');");
  const explain = {
    what: 'Run the report program.',
    why: 'Check the report in this folder.',
    effect: 'The program may change the temporary copy.',
  };
  const done = desk.invoke('explain_action', { ...explain, proposal: offer.proposal });
  assert(gate.settle(offer.proposal, true));
  const result = await done;
  assert.equal(result.output, 'from child: two words|A&B');
  assert.equal(result.exitCode, 1);
  assert.equal(result.programExitCode, 7);
  assert.equal(await readFile(path.join(root, 'apps/web/report.cjs'), 'utf8'), "console.log('later');");
  assert.equal(desk.copies.size, 0);
  const other = await run(desk, cmd('cd /d apps\\web && node report.cjs unlike'));
  const decision = desk.invoke('explain_action', { ...explain, proposal: other.proposal });
  gate.settle(other.proposal, false);
  assert.equal((await decision).status, 'declined');
  await assert.rejects(
    run(desk, ['node', 'report.cjs', 'unlike'], { directory: 'apps/web' }),
    /already declined/,
  );
  const explicit = await run(desk, ps('Test-Path -LiteralPath package.json'), {
    requestPermission: true,
  });
  assert.equal(explicit.status, 'explanation_required');
  assert.equal(executions.length, 1);
});
test('native script evidence follows the declaring file, its line, and the feasible current directories', () => {
  const files = {
    'tools/check.ps1': "Set-Location -LiteralPath 'apps\\web' -ErrorAction Stop\nnpm.cmd run generate",
    'tools/check.cmd': '@echo off\r\nrem local report\r\ncd /d apps\\web && npm.cmd run generate\r\n',
    'apps/web/package.json': JSON.stringify({ scripts: { generate: 'echo written > report.txt' } }),
  };
  for (const argv of [
    ps('Set-Location -LiteralPath apps/web -ErrorAction Stop; npm.cmd run generate'),
    ['pwsh', '-File', 'tools\\check.ps1'],
    cmd('call tools\\check.cmd'),
  ]) {
    const result = commandEffects(argv, { native: true, readSource: (f) => files[f] ?? null });
    assert(result.review);
    assert(result.hazards.includes('output'), JSON.stringify(result));
    assert(result.evidence.some((e) => e.source.file === 'apps/web/package.json'));
    if (argv.includes('-File'))
      assert(
        result.evidence.some((e) => e.via.some((s) => s.file === 'tools/check.ps1' && s.line === 2)),
      );
  }
  const ambiguous = commandEffects(sh('cd apps/web; npm run generate'), {
    native: true,
    readSource: (f) => files[f] ?? null,
  });
  assert(!ambiguous.hazards.includes('output'));
  assert(ambiguous.conditionalHazards.includes('output'));
  assert(ambiguous.evidence.some((e) => e.whenDirectory === 'apps/web'));
  assert(contradicts(ambiguous, { what: 'This only reads files.', effect: 'It has no side effects.' }));
  const impossible = commandEffects(sh('false && cd apps/web; npm run generate'), {
    native: true,
    readSource: (f) => files[f] ?? null,
  });
  assert(!impossible.evidence.some((e) => e.source.file === 'apps/web/package.json'));
});

test('unsupported syntax and ambiguous working directories retain the existing review route', () => {
  for (const argv of [
    ps('Set-Location -LiteralPath apps/web && Get-Content -LiteralPath rows.txt'),
    cmd('cd apps/web & npm run report'),
    sh('cd apps/web; node report.cjs'),
    ps('Set-Location -LiteralPath apps/web; npm run report'),
    cmd('cd /d C:\\other && node report.cjs'),
    sh('cd apps/web 2>/dev/null && node report.cjs'),
    ps('Get-Content -LiteralPath x | Unrecognized-Filter'),
  ])
    assert.equal(portableCommand(argv), null, JSON.stringify(argv));
  for (const argv of [
    cmd('type package.json & independent-tool'),
    ps('Get-Content -Raw -LiteralPath package.json; independent-tool'),
    zsh('cat package.json; independent-tool'),
  ])
    assert.equal(readPlan(argv), null);
  assert.deepEqual(
    verificationPrograms(ps('Set-Location -LiteralPath apps/web -ErrorAction Stop; npm.cmd test')),
    ['npm'],
  );
});

test('bounded folder analysis contains every independently enumerated execution of each generated three-stage program', () => {
  // The reference expands every concrete success/failure trace without joining
  // paths or sharing the engine's transfer functions.
  const actions = ['tool', 'enter', 'push', 'pop'],
    joins = [';', '&&', '||'];
  let checked = 0;
  for (const dialect of ['cmd', 'pwsh', 'sh']) {
    const supported = dialect === 'sh' ? actions.slice(0, 2) : actions;
    for (const a of supported)
      for (const b of supported)
        for (const c of supported)
          for (const j of joins)
            for (const k of joins) {
              const list = [a, b, c],
                ops = ['', j, k];
              const rows = list.map((action, i) => ({
                join: ops[i],
                words:
                  action === 'tool'
                    ? ['program']
                    : action === 'enter'
                      ? ['cd', 'area']
                      : action === 'push'
                        ? [dialect === 'cmd' ? 'pushd' : 'Push-Location', 'saved']
                        : [dialect === 'cmd' ? 'popd' : 'Pop-Location'],
              }));
              let states = [{ cwd: '', stack: [], ok: true }];
              const reached = [];
              for (let i = 0; i < rows.length; i++) {
                const next = [],
                  seen = new Set();
                reached.push(seen);
                for (const s of states) {
                  if ((ops[i] === '&&' && !s.ok) || (ops[i] === '||' && s.ok)) {
                    next.push(s);
                    continue;
                  }
                  seen.add(s.cwd);
                  if (list[i] === 'tool') {
                    next.push({ ...s, ok: true }, { ...s, ok: false });
                    continue;
                  }
                  if (list[i] === 'pop' && !s.stack.length) {
                    next.push({ ...s, ok: dialect !== 'cmd' });
                    continue;
                  }
                  const folder =
                    list[i] === 'pop'
                      ? s.stack.at(-1)
                      : [s.cwd, list[i] === 'enter' ? 'area' : 'saved'].filter(Boolean).join('/');
                  const stack =
                    list[i] === 'push'
                      ? [...s.stack, s.cwd]
                      : list[i] === 'pop'
                        ? s.stack.slice(0, -1)
                        : s.stack;
                  next.push({ cwd: folder, stack, ok: true }, { ...s, ok: false });
                }
                states = next;
              }
              const actual = new Map(),
                result = terminalFlow(rows, dialect, '', (s, dirs) => actual.set(s, new Set(dirs)));
              for (let i = 0; i < rows.length; i++)
                assert.deepEqual(actual.get(rows[i]) ?? new Set(), reached[i]);
              const signatures = (xs) => new Set(xs.map((s) => JSON.stringify([s.cwd, s.stack, s.ok])));
              assert.deepEqual(signatures(result), signatures(states));
              checked++;
            }
  }
  assert.equal(checked, 1224);
  const many = Array.from({ length: 24 }, (_, i) => ({ words: ['cd', 'p' + i], join: ';' }));
  const bounds = [],
    result = terminalFlow(
      many,
      'sh',
      '',
      () => {},
      (s) => bounds.push(s),
    );
  assert(result.length <= 12);
  assert(bounds.length);
  assert(result.some((s) => s.cwd === null));
});

test('native approval uses the reported workspace, never substitutes the open project for a private or external folder', async (t) => {
  const { root } = await fixture(t);
  const client = await mkdtemp(path.join(os.tmpdir(), 'tc-native-client-'));
  t.after(() => rm(client, { recursive: true, force: true }));
  await writeFile(
    path.join(root, 'apps/web/package.json'),
    JSON.stringify({ scripts: { report: 'echo built > summary.txt' } }),
  );
  const request = {
    tool: 'item/commandExecution/requestApproval',
    shell: 'pwsh',
    command: 'npm run report',
    cwd: path.join(root, 'apps/web'),
  };
  const options = { projectRoot: root, clientRoot: client, platform: 'win32' };
  const direct = nativeCommandReview(request, options);
  assert(direct.review && direct.hazards.includes('output'));
  assert.equal(direct.evidence[0].source.file, 'apps/web/package.json');
  for (const cwd of [client, os.tmpdir(), undefined, 'apps/web']) {
    const isolated = nativeCommandReview({ ...request, cwd }, options);
    assert(!isolated.hazards.includes('output'));
    assert.deepEqual(isolated.evidence, []);
  }
  await writeFile(path.join(root, '.tracecodeignore'), 'apps/web/package.json\n');
  assert(!nativeCommandReview(request, options).hazards.includes('output'));
  const unknown = nativeCommandReview({ ...request, shell: undefined }, options);
  assert(unknown.review);
  assert.match(unknown.boundaries.join(' '), /did not report a shell/);
});

test('an ordinary start script, an unknown Windows script, and an unavailable entry retain their original startup', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tc-start-preservation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = {
    basic: ['node entry.cjs', null],
    dynamic: ['powershell.exe -NoProfile -File start.ps1', "Write-Output 'preparing'\nnode entry.cjs"],
    missing: ['cmd.exe /d /c "node missing.cjs"', null],
    plain: ['powershell.exe -NoProfile -Command "node entry.cjs"', null],
  };
  for (const [dir, [start, script]] of Object.entries(modules)) {
    const folder = path.join(root, dir);
    await mkdir(folder);
    await writeFile(
      path.join(folder, 'package.json'),
      JSON.stringify({ name: dir, scripts: { start } }),
    );
    await writeFile(path.join(folder, 'entry.cjs'), "console.log('ready')");
    if (script) await writeFile(path.join(folder, 'start.ps1'), script);
  }
  const snapshot = await snapshotProject(root);
  try {
    const targets = await planProject(snapshot);
    for (const dir of Object.keys(modules)) {
      const app = targets.find((s) => s.dir === dir && s.adapter === 'oci');
      assert.deepEqual(app.run, ['npm', 'run', 'start']);
      assert.equal(app.blocked, undefined);
      assert.equal(Boolean(app.portableScripts), dir === 'plain', dir);
    }
  } finally {
    await snapshot.close();
  }
});
test('a guarded syntax check reads the child source and an ambiguous native shim retains its original request', async (t) => {
  const { root, desk } = await fixture(t);
  const observed = [];
  desk.performObservation = async (op) => {
    observed.push(op);
    return { status: 'planned' };
  };
  const r = await run(
    desk,
    ps('Set-Location -LiteralPath apps/web -ErrorAction Stop; node.exe --check report.cjs'),
  );
  assert.equal(r.status, 'planned');
  assert.equal(observed[0].kind, 'verification');
  assert.equal(desk.copies.size, 0);
  await writeFile(path.join(root, 'apps/web/npm.cmd'), '@echo fixture');
  const argv = cmd('cd /d apps\\web && npm.cmd run report');
  const proposal = await run(desk, argv);
  assert.equal(proposal.status, 'explanation_required');
  assert.deepEqual(desk.pending.get(proposal.proposal).argv, argv);
  assert(!desk.pending.get(proposal.proposal).dialect);
});

test('opaque Windows source blocks preserve preceding evidence without attributing documentation to execution', () => {
  const psFile =
    "Set-Content -LiteralPath summary.txt -Value ready\n$example = @'\nRemove-Item retired.txt\n'@\n";
  const p = commandEffects(['powershell.exe', '-File', 'docs.ps1'], {
    external: true,
    readSource: (f) => (f === 'docs.ps1' ? psFile : null),
  });
  assert(p.hazards.includes('replace'));
  assert(!p.hazards.includes('remove'));
  assert(p.boundaries.length);
  const bat = '@echo off\r\necho ready > summary.txt\r\ngoto end\r\ndel retired.txt\r\n:end\r\n';
  const b = commandEffects(['cmd.exe', '/d', '/c', 'notes.cmd'], {
    external: true,
    readSource: (f) => (f === 'notes.cmd' ? bat : null),
  });
  assert(b.hazards.includes('output'));
  assert(!b.hazards.includes('remove'));
  assert.equal(b.evidence[0].source.line, 2);
  assert(b.boundaries.length);
});

test('ambiguous native argument binding stays with the submitted shell', () => {
  for (const argv of [
    ps("node.exe report.cjs ''"),
    ps("node.exe report.cjs 'blue\"green'"),
    ps("npm.cmd run report -- 'A&B'"),
    cmd('node.exe report.cjs "folder with spaces\\"'),
  ]) {
    assert.equal(portableCommand(argv), null, JSON.stringify(argv));
  }
  assert.deepEqual(portableCommand(ps("node.exe report.cjs 'two words'")).argv, [
    'node',
    'report.cjs',
    'two words',
  ]);
});
