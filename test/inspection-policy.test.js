import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPlan, answerReadPlan } from '../lib/coding/read-command.js';
import { verificationPlan } from '../lib/coding/verification-plan.js';
import { commandEffects } from '../lib/coding/command-effects.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { orbitCheck } from './verification-examples.js';

test('complete observation plans preserve conditional status and never accept a partially classified command', async () => {
  const inventory = {
    tools: [
      { name: 'node', paths: ['/usr/local/bin/node'] },
      { name: 'chromium', paths: [] },
    ],
    nodeVersion: 'v24.12.0',
  };
  let lookups = 0;
  const context = {
    cwd: 'ui',
    inspect: async () => {
      lookups++;
      return inventory;
    },
    read: () => 'first\nsecond\nthird\n',
    list: () => ['index.html'],
  };
  for (const [script, expected, status] of [
    ['which chromium || command -v node', '/usr/local/bin/node', 0],
    ['which chromium && echo browser; node --version', 'v24.12.0', 0],
    ['which chromium 2>/dev/null || command -v node >/dev/null; echo done', 'done', 0],
    ['command -v node && which chromium', '/usr/local/bin/node', 1],
    ['for tool in chromium node; do command -v "$tool" || true; done', '/usr/local/bin/node', 0],
    ["head -n 1 'one file.txt'; tail -n 1 one.txt", 'first\nthird', 0],
    ['ls -1; pwd', 'index.html\n/work/ui', 0],
  ]) {
    const plan = readPlan(['sh', '-c', script], 'ui');
    assert.ok(plan, script);
    const before = lookups,
      result = await answerReadPlan(plan, context);
    assert.equal(result.output, expected);
    assert.equal(result.exitCode, status);
    assert.ok(lookups - before <= 1);
  }
  for (const argv of [
    ['sh', '-c', 'which node; fixture-program'],
    ['sh', '-c', 'command -v node > report.txt'],
    ['sh', '-c', 'echo hi < report.txt'],
    ['sh', '-c', 'which node | head'],
    ['sh', '-c', 'which node', 'other'],
    ['which', '--all'],
    ['cat', '../note.txt'],
    ['head', '-n', '4000', 'notes.txt'],
    ['ls', '.git'],
    ['sh', '-c', 'command -v node &&'],
    ['sh', '-c', 'command -v "$tool"'],
    ['custom-node', '--version'],
  ]) {
    assert.equal(readPlan(argv), null, JSON.stringify(argv));
    assert.equal(commandEffects(argv).review, true);
  }
  assert.equal(commandEffects(['which', 'node'], { requested: true }).review, true);
  assert.equal(commandEffects(['which', 'node'], { native: true }).review, true);
  assert.equal(commandEffects(['which', 'node'], { external: true }).review, true);
});

test('verification accounts for source inputs, local helper parameters, modules, and bounded output', async () => {
  const orbit = await readFile(new URL('../examples/studio/orbit/game.js', import.meta.url), 'utf8');
  const read = (file) => {
    if (file === 'package.json') {
      const e = Error('missing manifest');
      e.code = 'ENOENT';
      throw e;
    }
    return orbit;
  };
  for (const argv of [
    ['node', '-e', orbitCheck],
    ['sh', '-c', "node - <<'JS'\n" + orbitCheck + '\nJS'],
    ['node', '--eval', "const assert=require('node:assert/strict');assert.equal(2+2,4);"],
    ['node', '--check', 'game.js'],
    ['node', '-e', "console.log(require('fs').readFileSync('game.js','utf8').length)"],
  ])
    assert.ok(verificationPlan(argv, '', read), JSON.stringify(argv).slice(0, 100));
  for (const code of [
    "const fs=require('fs');fs.writeFileSync('result.txt','hello');console.log('saved')",
    "console.log(require('node:os').platform())",
    'console.log(process.env)',
    "const fs=require('fs');console.log(fs.readFileSync('../notes.txt','utf8'))",
    "const fs=require('fs');const name='game.js';console.log(fs.readFileSync(name,'utf8'))",
    "const vm=require('vm');const src=['x'].join('');vm.runInNewContext(src,{});console.log('ok')",
    "const vm=require('vm');let src='0';src='1';vm.runInNewContext(src,{});console.log('ok')",
    "const assert=require('assert');import('node:fs');assert.ok(true)",
    "const fs=require('fs');const alias=fs;console.log(alias)",
  ])
    assert.equal(verificationPlan(['node', '-e', code], '', read), null, code);
  assert.equal(
    verificationPlan(['sh', '-c', "node <<'JS'\nconsole.log(1)\nJS\necho more\nJS"], '', read),
    null,
  );
  assert.equal(verificationPlan(['node', '--inspect', 'game.js'], '', read), null);
  assert.equal(
    verificationPlan(
      ['node', '-e', orbitCheck],
      '',
      () => "require('node:fs').writeFileSync('fixture','sample')",
    ),
    null,
  );
  assert.equal(
    verificationPlan(['node', '-e', orbitCheck], '', () => 'x'.repeat(32769)),
    null,
  );
  const r = commandEffects(['node', 'check.js'], {
    readSource: () => "const fs=require('node:fs');\nfs.writeFileSync('note.txt','sample')",
  });
  assert.equal(r.title, 'Write output');
  assert.equal(r.evidence[0].source.line, 2);
  assert.equal(
    commandEffects(['node', '-e', "console.log('writeFileSync and fetch')"]).hazards.includes('output'),
    false,
  );
  assert.ok(
    commandEffects([
      'node',
      '-e',
      "const {request}=require('node:https');request('https://example.invalid')",
    ]).hazards.includes('network'),
  );
});

test('regular project reads are local, mask recognized credentials, and honor an explicit one-time decision', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-inspection-policy-'));
  const ctrl = new AbortController(),
    events = [],
    gate = new ConsentBook(ctrl.signal, (v) => events.push(v));
  const desk = new ChatWorkspace({
    project: { snapshot: { origin: root } },
    signal: ctrl.signal,
    gate,
    run() {
      throw Error('Unexpected shell execution');
    },
  });
  t.after(async () => {
    ctrl.abort();
    await desk.close();
    await rm(root, { recursive: true, force: true });
  });
  const sample = ['ghp', 'x'.repeat(36)].join('_');
  await writeFile(path.join(root, 'info.txt'), 'a\n' + sample + '\nb\n');
  await writeFile(path.join(root, '.env'), 'fixture=only');
  const op = { argv: ['cat', 'info.txt'] };
  const quiet = await desk.invoke('run_command', op);
  assert.equal(quiet.exitCode, 0);
  assert.ok(!quiet.output.includes(sample));
  assert.equal((await desk.invoke('run_command', { argv: ['ls', '-1'] })).output, 'info.txt');
  assert.equal(events.length, 0);
  const offered = await desk.invoke('run_command', { ...op, requestPermission: true });
  assert.equal(offered.status, 'explanation_required');
  await assert.rejects(desk.invoke('run_command', op), /outstanding/);
  const decision = desk.invoke('explain_action', {
    proposal: offered.proposal,
    what: 'Read the project notes.',
    why: 'Check the current wording.',
    effect: 'Return the text to this conversation.',
  });
  assert.ok(gate.settle(offered.proposal, false));
  assert.equal((await decision).status, 'declined');
  await assert.rejects(desk.invoke('run_command', op), /already declined/);
  const shared = await desk.invoke('run_command', {
    argv: ['which', 'node'],
    share: [{ file: 'info.txt' }],
  });
  assert.equal(shared.status, 'explanation_required');
});

test('compound lookup plans agree with an independent exit-status table', async () => {
  const words = [
    ['true', 0, ''],
    ['which present', 0, '/bin/present'],
    ['which absent', 1, ''],
    ['echo ready', 0, 'ready'],
  ];
  const ctx = {
    inspect: async (names) => ({
      tools: names.map((name) => ({ name, paths: name === 'present' ? ['/bin/present'] : [] })),
    }),
  };
  for (const [first, fs, fo] of words)
    for (const [second, ss, so] of words)
      for (const join of [';', '&&', '||']) {
        const runSecond = join === ';' || (join === '&&' ? fs === 0 : fs !== 0);
        const expected = [fo, runSecond ? so : ''].filter(Boolean).join('\n');
        const r = await answerReadPlan(readPlan(['sh', '-c', [first, join, second].join(' ')]), ctx);
        assert.equal(r.exitCode, runSecond ? ss : fs);
        assert.equal(r.output, expected);
      }
});
test('installing an absent verifier requires its own scoped consent and a decline cannot trigger a download', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-missing-verifier-'));
  const ctrl = new AbortController(),
    gate = new ConsentBook(ctrl.signal, () => {});
  const desk = new ChatWorkspace({
    project: { snapshot: { origin: root } },
    signal: ctrl.signal,
    gate,
  });
  t.after(async () => {
    ctrl.abort();
    await desk.close();
    await rm(root, { recursive: true, force: true });
  });
  desk.inventory = async () => {
    const err = Error('Missing verifier');
    err.code = 'TC_VERIFIER_MISSING';
    throw err;
  };
  const result = await desk.invoke('inspect_tools', { names: ['node'] });
  assert.equal(result.status, 'explanation_required');
  assert.match(result.assessment.action, /Download/);
  const pending = desk.invoke('explain_action', {
    proposal: result.proposal,
    what: 'Download the fixed runtime.',
    why: 'The local check needs a runtime.',
    effect: 'The download uses network and disk space.',
  });
  assert.ok(gate.settle(result.proposal, false));
  assert.equal((await pending).status, 'declined');
  await assert.rejects(desk.invoke('inspect_tools', { names: ['gcc'] }), /declined/);
  desk.readOnly = true;
  assert.equal((await desk.invoke('inspect_tools', { names: ['node'] })).status, 'setup_required');
});
