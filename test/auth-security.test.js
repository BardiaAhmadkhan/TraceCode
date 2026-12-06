import { SourceMonitor } from '../lib/security/source-monitor.js';
import { setTimeout as wait } from 'node:timers/promises';
import { branchCases } from './auth-branches.js';
import { securityBrief, inventory } from '../lib/security/profile.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { authCases } from './auth-security-cases.js';
import { inspectCode, newCodeFindings } from '../lib/security/code-review.js';
import { authCandidate, confirmedAuth } from '../lib/security/auth-policy.js';
import { EditReview } from '../lib/security/edit-review.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';

for (const lang of ['JavaScript and TypeScript', 'Python']) {
  test(
    lang + ' credential reviews identify intended uses and leave benign operations clear',
    async () => {
      const errors = [];
      for (const [name, file, source, rule, confidence = 'confirmed'] of authCases.filter(
        (c) => (lang === 'Python') === c[1].endsWith('.py'),
      )) {
        const r = await inspectCode(file, source);
        try {
          assert.deepEqual(
            r.findings.map((f) => [f.rule, f.confidence]),
            rule ? [[rule, confidence]] : [],
          );
          assert.equal(r.partial, false);
        } catch (e) {
          errors.push({
            name,
            expected: rule,
            actual: r.findings.map((f) => [f.rule, f.line, f.confidence]),
            partial: r.partial,
          });
        }
      }
      assert.deepEqual(errors, []);
    },
  );
}
test('differential auth review preserves logical identity across edits and ranks confirmed findings first', async () => {
  const source =
    'function observe(request){\nconst v=request.headers.authorization;\nconsole.info(v);\n}';
  const wrapped =
    '// Heading\nfunction observe(request) {\n  const v = request.headers.authorization;\n  console.info(\n    v\n  );\n}\n';
  assert.deepEqual(await newCodeFindings('a.ts', source, wrapped), []);
  const extra = wrapped.replace('  console.info(', '  console.info(v);\n  console.info(');
  const added = await newCodeFindings('a.ts', source, extra);
  assert.equal(added.length, 1);
  assert.equal(added[0].rule, 'credential-log');
  assert.ok(confirmedAuth(added[0]));
  assert.equal(added[0].evidenceId, undefined);
  const maybe =
    'function audit(req,flag){let x="";if(flag)x=req.headers.authorization;console.info(x)}';
  const direct = 'function audit(req){const x=req.headers.authorization;console.info(x)}';
  assert.ok(confirmedAuth((await newCodeFindings('a.ts', maybe, direct))[0]));
  assert.deepEqual(await newCodeFindings('a.ts', direct, maybe), []);
});
test('managed edit returns safe remediation in the same tool result and keeps the working version intact', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-auth-edits-'));
  const controller = new AbortController(),
    review = new EditReview(),
    project = {
      snapshot: { origin: root },
      security: { review: (...args) => review.review(...args), changed() {} },
    };
  const desk = new ChatWorkspace({ project, signal: controller.signal }),
    file = 'auth.ts';
  const changes = [];
  desk.recordEdit = (v) => changes.push(v);
  t.after(async () => {
    controller.abort();
    await desk.close();
    await review.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const original = 'export const resetToken = crypto.randomUUID();\n';
  await writeFile(path.join(root, file), original);
  const basis = await desk.invoke('read_file', { file });
  const bad = 'export const resetToken = Math.random().toString(36);';
  const selection = (await desk.invoke('search_project', { text: 'crypto.randomUUID()', path: file }))
    .matches[0].match;
  for (const [tool, args] of [
    ['write_file', { file, expectedHash: basis.hash, text: bad }],
    ['edit_lines', { file, base: basis.hash, edits: [{ first: 1, last: 1, lines: [bad] }] }],
    ['replace_match', { match: selection, text: 'Math.random().toString(36)' }],
  ]) {
    const r = await desk.invoke(tool, args);
    assert.equal(r.status, 'revise_edit');
    assert.equal(r.saved, false);
    assert.equal(r.checks[0].rule, 'predictable-token');
    assert.ok(r.checks[0].sourceLine);
    assert.equal(await readFile(path.join(root, file), 'utf8'), original);
  }
  assert.equal(changes.length, 0);
  assert.equal(
    (await desk.invoke('replace_match', { match: selection, text: 'globalThis.crypto.randomUUID()' }))
      .saved,
    true,
  );
  assert.equal(changes.length, 1);
  assert.equal(desk.heldFiles.size, 0);
  const pendingFile = 'sessions.ts';
  project.security.review = async () => null;
  const pending = await desk.invoke('write_file', {
    file: pendingFile,
    expectedHash: 'new',
    text: bad,
  });
  assert.equal(pending.status, 'review_pending');
  assert.equal(pending.saved, false);
  await assert.rejects(access(path.join(root, pendingFile)), { code: 'ENOENT' });
  let calls = 0;
  project.security.review = async () => {
    calls++;
    throw Error('Unexpected auth review');
  };
  const style = await desk.invoke('write_file', {
    file: 'theme.css',
    expectedHash: 'new',
    text: '.reset-token{color:teal}',
  });
  assert.equal(style.saved, true);
  assert.equal(calls, 0);
});
test('review jobs share exact proposals, retain bounded outcomes, and close with their owner', async () => {
  const review = new EditReview();
  try {
    const text = authCases.find(([label]) => label === 'reset-code')[2];
    const one = review.review('account.ts', '', text),
      two = review.review('account.ts', '', text);
    assert.equal(review.jobs.size, 1);
    const [a, b] = await Promise.all([one, two]);
    assert.equal(a[0].rule, 'predictable-token');
    assert.deepEqual(a, b);
    a[0].rule = 'changed-by-caller';
    assert.equal((await review.review('account.ts', '', text))[0].rule, 'predictable-token');
    const worker = review.worker;
    await review.close();
    assert.equal(worker.threadId, -1);
    assert.equal(review.jobs.size, 0);
    assert.equal(review.answers.size, 0);
    assert.equal(await review.review('a.ts', '', text), null);
  } finally {
    await review.close();
  }
});
test('benign appearances and oversized or unrelated source avoid auth analysis', () => {
  assert.equal(
    authCandidate('theme.css', authCases.find(([label]) => label === 'reset-code')[2]),
    false,
  );
  assert.equal(authCandidate('palette.ts', 'const hue = Math.random()*360;'), false);
  for (const id of ['public-checksum-and-token', 'public-clock-with-auth-field']) {
    const [, file, source] = authCases.find((c) => c[0] === id);
    assert.equal(authCandidate(file, source), false, id);
  }
  assert.equal(
    authCandidate(
      'auth.ts',
      ' '.repeat(262145) + authCases.find(([label]) => label === 'reset-code')[2],
    ),
    false,
  );
});

test('conditional security judgments follow the independent branch truth table in both syntaxes', async () => {
  for (const [name, file, text, rule, confidence] of branchCases()) {
    const r = await inspectCode(file, text);
    assert.deepEqual(
      r.findings.map((x) => [x.rule, x.confidence]),
      rule ? [[rule, confidence]] : [],
      name,
    );
  }
});
test('requested security work gets purpose-specific guidance and a style-only request keeps its short brief', () => {
  const scopes = inventory(['src/auth.ts', 'src/panel.css']);
  const brief = (file, task) => securityBrief(scopes, { selection: { file } }, task);
  assert.match(
    brief('src/auth.ts', 'Issue password reset links'),
    /cryptographically secure randomness/,
  );
  assert.match(brief('src/auth.ts', 'Store user passwords'), /adaptive password hash/);
  assert.match(brief('src/auth.ts', 'Add logging for sign-in diagnostics'), /Omit passwords/);
  assert.equal(
    brief('src/panel.css', 'Change the color of the password reset button'),
    brief('src/panel.css', 'Change the button color'),
  );
});

test('working files and passive inventory both downgrade uncertain local Python imports and recover after removal', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-python-binding-')),
    review = new EditReview(root),
    file = 'auth.py',
    body = 'import random\nreset_token=str(random.getrandbits(80))';
  await writeFile(path.join(root, file), body);
  let state;
  const monitor = new SourceMonitor(
    root,
    (v) => {
      state = v;
    },
    { debounce: 20, interval: 60000 },
  );
  t.after(async () => {
    monitor.close();
    await monitor.running;
    await review.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  async function stateIs(confidence) {
    const end = Date.now() + 8000;
    while (!state?.items.some((r) => r.rule === 'predictable-token' && r.confidence === confidence)) {
      if (Date.now() > end) assert.fail('Binding did not converge');
      await wait(25);
    }
  }
  await stateIs('confirmed');
  const first = await review.review(file, '', body);
  assert.equal(first[0].confidence, 'confirmed');
  await writeFile(path.join(root, 'random.py'), '# local implementation\n');
  await stateIs('review');
  const ambiguous = await review.review(file, '', body);
  assert.equal(ambiguous[0].reason, 'binding');
  assert.ok(!JSON.stringify(state.items).includes('bindingModules'));
  assert.ok(!JSON.stringify(ambiguous).includes('evidenceId'));
  await rm(path.join(root, 'random.py'));
  await stateIs('confirmed');
  assert.equal((await review.review(file, '', body))[0].confidence, 'confirmed');
});

test('concurrent distinct reviews are bounded and a proposal can be retried after capacity returns', async () => {
  const reviews = new EditReview(),
    source = authCases.find((c) => c[0] === 'reset-code')[2];
  try {
    const jobs = Array.from({ length: 4 }, (_, i) => reviews.review('file' + i + '.ts', '', source));
    assert.equal(await reviews.review('next.ts', '', source), null);
    await Promise.all(jobs);
    const retry = await reviews.review('next.ts', '', source);
    assert.ok(confirmedAuth(retry[0]));
  } finally {
    await reviews.close();
  }
  const closing = new EditReview(),
    pending = closing.review('auth.ts', '', source);
  await closing.close();
  assert.equal(await pending, null);
});
