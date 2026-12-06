import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TerminalPrivacy, terminalPlain, terminalExcerpt } from '../lib/security/terminal-text.js';
import { command } from '../lib/studio/process.js';
import { ChatHistory } from '../lib/coding/chat-history.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { openChatBridge } from '../lib/coding/chat-tools.js';
import { ConsentBook, permissionContext } from '../lib/coding/consent.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { commandEffects } from '../lib/coding/command-effects.js';
import { contradicts } from '../lib/coding/command-shape.js';
import { readPlan, answerReadPlan } from '../lib/coding/read-command.js';
import { assessTerminal } from './assess-terminal.js';
const sample = 'cedar-fixture-value',
  other = 'lilac-fixture-value';
const explanation = {
  what: 'Prepare the project report.',
  why: 'Check the requested result.',
  effect: 'This may write a report in the temporary copy.',
};
async function workspace(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-terminal-case-')),
    ctl = new AbortController(),
    events = [];
  const gate = new ConsentBook(ctl.signal, (v) => events.push(v), options.timeouts);
  const desk = new ChatWorkspace({
    project: { snapshot: { origin: root } },
    gate,
    signal: ctl.signal,
    ...options,
  });
  t.after(async () => {
    ctl.abort();
    await desk.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, gate, desk, events, ctl };
}
test('terminal decisions resolve routine inspections, identify transfer direction and retain general command review', async () => {
  const r = await assessTerminal();
  assert.equal(r.automaticCorrect, 6);
  assert.equal(r.incorrect, 0);
  assert.equal(r.reviewedControls, 3);
  assert.ok(
    r.responseFileIdentified && r.inputFileIdentified && r.headerConcealed && r.publicDiagnosticKept,
  );
});
test('bounded text pipelines preserve records, literal matching, UTF-8 budgets, short-circuiting and last-stage exit status', async () => {
  const body = '🟢 Visit[1]\nempty\n🟢 Visit[1]';
  const run = async (s, read = () => body) => {
    const plan = readPlan(['sh', '-c', s]);
    assert.ok(plan, s);
    return answerReadPlan(plan, { read, cwd: 'project' });
  };
  for (const [s, out, status] of [
    ["cat a.txt | grep -Fn 'Visit[1]' | tail -n 1", '3:🟢 Visit[1]', 0],
    ['cat a.txt | wc -l', '2', 0],
    ['grep -Fc absent a.txt', '0', 1],
    ['rg -Fc absent a.txt', '', 1],
    ['grep -Fq absent a.txt && cat skipped.txt || echo another', 'another', 0],
    ['grep -Fq empty a.txt || cat skipped.txt', '', 0],
    ['cat a.txt | grep -F absent | wc -l && echo counted', '0\ncounted', 0],
    ['cat a.txt | head -n 0 | wc -l', '0', 0],
    ['cat a.txt; echo next', body + 'next', 0],
  ]) {
    const r = await run(s, (f) => {
      assert.equal(f, 'a.txt');
      return body;
    });
    assert.equal(r.output, out, s);
    assert.equal(r.exitCode, status, s);
  }
  for (const s of [
    'cat a.txt | fixture-helper',
    'grep -F empty a.txt > report.txt',
    'cat a.txt | wc -c',
    'cat a.txt | tail -f',
    'grep -F empty *.txt',
    'wc -l ../archive.txt',
    'cat a.txt |',
    'cat a.txt | cat other.txt',
  ]) {
    assert.equal(readPlan(['sh', '-c', s]), null, s);
  }
  let reads = 0;
  const cache = await run('wc -l a.txt; wc -l a.txt', () => {
    reads++;
    return body;
  });
  assert.equal(reads, 1);
  assert.equal(cache.output, '2 a.txt\n2 a.txt');
  await assert.rejects(
    run('cat a.txt | grep -F 🟢'.replace('🟢', "'🟢'"), () => '🟢\n'.repeat(5000)),
    /limit/,
  );
  const first = await run('cat a.txt | grep -F keep | head -n 1', () => 'keep\n'.repeat(20000));
  assert.equal(first.output, 'keep');
});
test('terminal projection removes private roles, repeated argument values and rendering metadata before clipping', () => {
  const p = new TerminalPrivacy(['fixture-report', '--token', sample]);
  const message =
    '✓ Ready\nProxy-Authorization: Bearer ' +
    other +
    '\nresult ' +
    sample +
    ' ' +
    other +
    '\nCookie: session=' +
    other +
    '; tag=' +
    sample +
    '\nhttps://docs.example.invalid/demo?sig=' +
    sample +
    '\nDone';
  const text = p.text(message);
  assert.ok(!text.includes(sample) && !text.includes(other));
  assert.match(text, /✓ Ready/);
  assert.match(text, /Done/);
  const wide = Buffer.concat([
    Buffer.from([255, 254]),
    Buffer.from('Authorization: Bearer ' + sample, 'utf16le'),
  ]);
  assert.ok(!p.transcript(Buffer.from('Echo ' + sample), wide).includes(sample));
  assert.ok(p.artifactIssue(wide, 'report.bin'));
  assert.match(p.transcript(Buffer.from([255, 128]), Buffer.from('incomplete')), /withheld/i);
  const q = new TerminalPrivacy();
  q.learn('Set-Cookie: visit=' + sample + '; Path=/');
  assert.ok(!q.text('detail ' + sample).includes(sample));
  assert.ok(
    !new TerminalPrivacy()
      .text('{"Authorization": "Bearer ' + other + '"}\necho ' + other)
      .includes(other),
  );
  const rendered = terminalPlain('\x1b[32mReady\x1b[0m \x1b]0;Build window\x07 ✓\r\nOK');
  assert.equal(rendered, 'Ready  ✓\nOK');
  assert.equal(terminalPlain('Ready\x1b]0;Build window'), 'Ready');
  assert.equal(terminalPlain('line1\rline2\r\n', true), 'line1 line2\n');
  const clipped = terminalExcerpt(
    p.text('banner\n'.repeat(6000) + 'status ' + sample + ' ✓'),
    48,
    true,
  );
  assert.ok(Buffer.byteLength(clipped) <= 48 && !clipped.includes(sample));
  assert.ok(clipped.endsWith(' ✓'));
  assert.ok(p.artifactIssue(Buffer.from(message), 'report.txt'));
  assert.ok(!p.artifactIssue(Buffer.from('plain\r\nreport'), 'report.txt'));
  assert.ok(!p.artifactIssue(Buffer.from([0, 4, 128, 16]), 'picture.png'));
  assert.ok(p.artifactIssue(Buffer.alloc(2 * 1024 * 1024 + 1, 65), 'report.csv'));
  const over = new TerminalPrivacy();
  for (let i = 0; i < 110; i++) over.learn('X-API-Key: synthetic-value-' + i);
  assert.match(over.text('summary'), /withheld/i);
  assert.throws(() => over.text('summary', { strict: true }), /budget/);
});
test('transfer review binds project paths, separates output, request body and method, and reports analysis uncertainty', () => {
  const url = 'https://docs.example.invalid/manual';
  const inspect = (argv) => commandEffects(argv, { cwd: 'docs' });
  const read = inspect(['curl', '-o', 'report.txt', url]);
  assert.ok(read.review && read.hazards.includes('output') && !read.hazards.includes('publish'));
  assert.ok(read.effects.some((v) => v.includes('docs/report.txt')));
  const upload = inspect(['curl', '--data-binary', '@summary.txt', url]);
  assert.ok(upload.hazards.includes('publish'));
  assert.ok(upload.effects.some((s) => s.includes('docs/summary.txt')));
  const literal = inspect(['curl', '--data-raw', '@summary.txt', url]);
  assert.ok(!literal.effects.some((s) => s.includes('summary.txt')));
  const groups = inspect([
    'curl',
    '-o',
    'first.txt',
    'https://first.example.invalid',
    '--next',
    '-o',
    'next.txt',
    'https://next.example.invalid',
  ]);
  assert.ok(groups.effects.some((f) => f.includes('first.example.invalid') && f.includes('first.txt')));
  assert.ok(groups.effects.some((f) => f.includes('next.example.invalid') && f.includes('next.txt')));
  assert.ok(!groups.effects.some((f) => f.includes('first.example.invalid') && f.includes('next.txt')));
  const auth = inspect(['curl', '--header', 'Authorization: Bearer ' + sample, url]);
  assert.ok(auth.hazards.includes('credential') && !JSON.stringify(auth).includes(sample));
  assert.equal(
    contradicts(auth, { what: 'Contact the service.', effect: 'It uses no credentials.' }),
    true,
  );
  const method = inspect(['curl', '-X', 'POST', url]);
  assert.ok(method.hazards.includes('remote') && !method.hazards.includes('publish'));
  const ps = inspect([
    'Invoke-WebRequest',
    '-Uri',
    url,
    '-InFile',
    'summary.txt',
    '-OutFile',
    'report.txt',
  ]);
  assert.ok(ps.hazards.includes('publish') && ps.hazards.includes('output'));
  const prefix = inspect(['sh', '-c', 'printf info > summary.txt; if ready; then continue; fi']);
  assert.ok(prefix.hazards.includes('output') && prefix.boundaries.length);
  const native = commandEffects(['curl', '-o', 'report.txt', url], { native: true });
  assert.equal(
    contradicts(read, {
      what: 'Fetch the manual.',
      effect: 'The isolated sandbox has no network access.',
    }),
    false,
  );
  assert.equal(
    contradicts(native, {
      what: 'Fetch the manual.',
      effect: 'The command makes no network requests.',
    }),
    true,
  );
});
test('process diagnostics preserve separate streams and exact exit codes with one cumulative byte ceiling', async () => {
  const script =
    "const b=Buffer.from('港');process.stdout.write(b.subarray(0,1));process.stdout.write(b.subarray(1));process.stderr.write('check incomplete');process.exitCode=7;";
  const result = await command(process.execPath, ['-e', script], {
    collectStatus: true,
    maxBytes: 256,
  });
  assert.equal(result.exitCode, 7);
  assert.equal(result.stdout.toString(), '港');
  assert.equal(result.stderr.toString(), 'check incomplete');
  await assert.rejects(
    command(
      process.execPath,
      ['-e', "process.stdout.write('a'.repeat(96));process.stderr.write('b'.repeat(96))"],
      { collectStatus: true, maxBytes: 128 },
    ),
    /output exceeded/,
  );
  assert.equal((await command(process.execPath, ['-p', '12*2'])).toString().trim(), '24');
});
test('explicit approval, transcript privacy and abandoned snapshot ownership survive cancellation and retries', async (t) => {
  let runs = 0;
  const w = await workspace(t, {
    timeouts: { timeout: 3000, explanationTimeout: 60 },
    run: async () => {
      runs++;
      return { status: 'failed', exitCode: 7, output: 'Still waiting ' + sample };
    },
  });
  await writeFile(path.join(w.root, 'report.txt'), 'ready\n');
  const argv = ['fixture-report', '--token', sample];
  const held = await w.desk.invoke('run_command', { argv }),
    frozen = [...w.desk.copies][0].root;
  assert.equal(runs, 0);
  await delay(125);
  for (let i = 0; i < 50 && existsSync(frozen); i++) await delay(15);
  assert.equal(w.desk.copies.size, 0);
  assert.equal(existsSync(frozen), false);
  await assert.rejects(
    w.desk.invoke('explain_action', { proposal: held.proposal, ...explanation }),
    /available/,
  );
  const second = await w.desk.invoke('run_command', { argv });
  const waiting = w.desk.invoke('explain_action', {
    proposal: second.proposal,
    ...explanation,
    why: 'Check the result for ' + sample + '.',
  });
  assert.equal(w.events.at(-1).phase, 'waiting');
  assert.ok(!JSON.stringify(w.events).includes(sample));
  assert.equal(w.gate.settle(second.proposal, true), true);
  const done = await waiting;
  assert.equal(done.exitCode, 7);
  assert.ok(!done.output.includes(sample));
  assert.equal(runs, 1);
  const cancelled = await w.desk.invoke('run_command', { argv: ['fixture-report', 'again'] });
  const answer = w.desk.invoke('explain_action', { proposal: cancelled.proposal, ...explanation });
  await w.desk.close();
  assert.equal((await answer).status, 'cancelled');
  assert.equal(runs, 1);
  assert.equal(w.desk.copies.size, 0);
});
test('the default runtime download has separate consent and carries exactly the reviewed frozen input', async (t) => {
  let ready = false,
    downloads = 0,
    worked = '';
  const w = await workspace(t, {
    run: async (s) => {
      if (!ready) {
        const e = Error('Fixture runtime missing');
        e.code = 'TC_VERIFIER_MISSING';
        throw e;
      }
      worked = await readFile(path.join(s.root, 'summary.txt'), 'utf8');
      return { status: 'completed' };
    },
    prepareRuntime: async () => {
      ready = true;
      downloads++;
    },
  });
  await writeFile(path.join(w.root, 'summary.txt'), 'first revision');
  const offer = await w.desk.invoke('run_command', { argv: ['fixture-report', 'summary.txt'] });
  const consent = (offer, allow) => {
    const promise = w.desk.invoke('explain_action', { proposal: offer.proposal, ...explanation });
    assert.ok(w.gate.settle(offer.proposal, allow));
    return promise;
  };
  const setup = await consent(offer, true);
  assert.equal(setup.status, 'explanation_required');
  assert.match(setup.assessment.action, /Download/);
  assert.equal(downloads, 0);
  assert.equal(w.desk.copies.size, 1);
  await writeFile(path.join(w.root, 'summary.txt'), 'second revision');
  assert.equal((await consent(setup, true)).status, 'completed');
  assert.equal(worked, 'first revision');
  assert.equal(downloads, 1);
  assert.equal(w.desk.copies.size, 0);
  ready = false;
  const offered = await w.desk.invoke('run_command', { argv: ['fixture-report', 'summary.txt'] });
  const need = await consent(offered, true);
  assert.equal((await consent(need, false)).status, 'declined');
  assert.equal(downloads, 1);
  assert.equal(w.desk.copies.size, 0);
});

test('protected project reads redact before filtering and keep the project path and explicit decision scoped', async (t) => {
  let runs = 0;
  const w = await workspace(t, {
    run: async () => {
      runs++;
      throw Error('Unexpected command invocation');
    },
  });
  await writeFile(
    path.join(w.root, 'notes.txt'),
    'Authorization: Bearer ' + sample + '\nVisible status\n',
  );
  const literal = await w.desk.invoke('run_command', { argv: ['grep', '-F', sample, 'notes.txt'] });
  assert.equal(literal.exitCode, 1);
  assert.equal(literal.output, '');
  const explicit = await w.desk.invoke('run_command', {
    argv: ['sh', '-c', 'cat notes.txt | head -n 1'],
    requestPermission: true,
  });
  const pending = w.desk.invoke('explain_action', { proposal: explicit.proposal, ...explanation });
  assert.ok(w.gate.settle(explicit.proposal, true));
  const value = await pending;
  assert.match(value.output, /Authorization:/);
  assert.ok(!value.output.includes(sample));
  assert.equal(runs, 0);
  const bridge = await openChatBridge(w.desk, w.ctl.signal);
  try {
    const response = await fetch(bridge.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.key, 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'run_command', args: { argv: ['wc', '-l', 'missing.txt'] } }),
    });
    assert.equal(response.status, 409);
    assert.ok(!(await response.text()).includes(w.root));
  } finally {
    await bridge.close();
  }
});
test('native explanations receive bounded effect facts and stored permission receipts conceal sample fields on both write and legacy readback', () => {
  const privacy = new TerminalPrivacy(['fixture-report', '--token', sample]);
  const effect = commandEffects(
    ['curl', '--output', 'summary.txt', 'https://docs.example.invalid/overview'],
    { native: true },
  );
  const ctx = permissionContext(
    {
      task: 'Review the report.',
      reason: 'Checked ' + sample,
      tool: 'terminal',
      targets: ['summary.txt'],
    },
    effect,
    privacy,
  );
  assert.ok(!Object.hasOwn(ctx, 'command'));
  assert.ok(!JSON.stringify(ctx).includes(sample));
  assert.ok(ctx.effects.some((e) => e.includes('summary.txt')));
  const repo = new RequestHistory(),
    hist = new ChatHistory(repo),
    p = { snapshot: { origin: '/terminal-history-case' } };
  try {
    const block = {
      kind: 'permission',
      id: 'proposal',
      phase: 'allowed',
      title: 'Prepare report',
      effects: ['Authorization: Bearer ' + sample],
      scope: 'Project copy',
      explanation: { what: 'Prepare report', why: 'Checked ' + sample, effect: 'Read details' },
    };
    const row = {
      id: 'approval-readback',
      phase: 'complete',
      provider: 'codex',
      at: Date.now(),
      task: 'Review report',
      blocks: [block],
    };
    hist.begin(p, row);
    hist.save(p, row);
    assert.ok(
      !repo.db.prepare('SELECT body FROM chat_turns WHERE id=?').get(row.id).body.includes(sample),
    );
    // Simulate the on-disk shape of an earlier release using synthetic values.
    repo.db.prepare('UPDATE chat_turns SET body=? WHERE id=?').run(JSON.stringify(row), row.id);
    assert.ok(!JSON.stringify(hist.list(p, 'codex')).includes(sample));
    assert.ok(!JSON.stringify(hist.lookup(p, row.id)).includes(sample));
    assert.equal(hist.lookup(p, row.id).blocks[0].phase, 'allowed');
  } finally {
    repo.close();
  }
});

test('a failed permission receipt cannot authorize an action or leave its project copy held', async (t) => {
  let runs = 0;
  const w = await workspace(t, {
    run: async () => {
      runs++;
      return { status: 'completed' };
    },
  });
  await writeFile(path.join(w.root, 'notes.txt'), 'fixture');
  const ask = () => w.desk.invoke('run_command', { argv: ['fixture-report', 'notes.txt'] });
  const review = (p) => w.desk.invoke('explain_action', { proposal: p.proposal, ...explanation });
  w.gate.notify = ({ phase }) => {
    if (phase === 'waiting') throw Error('Fixture storage offline');
  };
  await assert.rejects(review(await ask()), /could not save the permission request/);
  assert.equal(w.desk.pending.size, 0);
  assert.equal(w.desk.copies.size, 0);
  w.gate.notify = ({ phase }) => {
    if (phase === 'allowed') throw Error('Fixture storage offline');
  };
  const p = await ask(),
    pending = review(p);
  assert.throws(() => w.gate.settle(p.proposal, true), /could not save the permission decision/);
  assert.equal((await pending).status, 'unrecorded');
  assert.equal(runs, 0);
  assert.equal(w.desk.copies.size, 0);
});

test('a waiting decision expires without granting or recording a user refusal', async (t) => {
  const w = await workspace(t, { timeouts: { timeout: 25, explanationTimeout: 1000 } });
  const args = { argv: ['pwd'], requestPermission: true };
  const p = await w.desk.invoke('run_command', args);
  const waiting = w.desk.invoke('explain_action', { proposal: p.proposal, ...explanation });
  await delay(55);
  assert.equal((await waiting).status, 'expired');
  const fresh = await w.desk.invoke('run_command', args);
  assert.notEqual(fresh.proposal, p.proposal);
  assert.equal(w.gate.settle(p.proposal, true), false);
  assert.equal(fresh.status, 'explanation_required');
});
test('aggregate file input is charged using original bytes and validates oversized argument vectors before acquiring a copy', async (t) => {
  const plan = readPlan(['sh', '-c', 'wc -l a.txt; wc -l b.txt; wc -l c.txt']);
  await assert.rejects(
    answerReadPlan(plan, { cwd: '', read: () => ({ text: 'protected', size: 2 * 1024 * 1024 }) }),
    /four MiB/,
  );
  const w = await workspace(t);
  await assert.rejects(
    w.desk.invoke('run_command', { argv: ['fixture-report', ...Array(5).fill('港'.repeat(2000))] }),
    /UTF-8 bytes/,
  );
  assert.equal(w.desk.copies.size, 0);
});
