import { workspaceTar } from '../lib/studio/archive.js';
import { digest } from '../lib/coding/files.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, rm, link } from 'node:fs/promises';
import { commandEffects, editEffects } from '../lib/coding/command-effects.js';
import { clientFileTargets } from '../lib/coding/chat-client.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { shellShape } from '../lib/coding/command-shape.js';

const effect = (argv, files = {}, cwd = '') =>
  commandEffects(argv, { cwd, readSource: (f) => files[f] ?? null });
test('shell review inspects frozen local scripts with actual cwd and source lines, within bounded uncertainty', () => {
  const files = {
    'ui/package.json': JSON.stringify({
      scripts: { precheck: 'echo first', check: 'sh tools/report.sh', postcheck: 'echo done' },
    }),
    'ui/tools/report.sh':
      "# A bounded report\n# Source line three\nprintf 'hello' > summary.txt\nsh tools/final.sh\n",
    'ui/tools/final.sh': '# Cleanup after validation\nrm stale-preview.txt\n',
  };
  const r = effect(['npm', '--prefix', 'ui', 'run', 'check'], files);
  assert.ok(r.review);
  assert.ok(r.hazards.includes('output') && r.hazards.includes('remove'));
  assert.deepEqual(r.evidence.find((e) => e.kind === 'output').source, {
    file: 'ui/tools/report.sh',
    line: 3,
  });
  assert.deepEqual(r.evidence.find((e) => e.kind === 'remove').via, [
    { file: 'ui/package.json', script: 'check' },
    { file: 'ui/tools/report.sh', line: 4 },
  ]);
  assert.equal(r.evidence.find((e) => e.kind === 'remove').source.line, 2);
  assert.ok(effect(['sh', '-c', 'cd ui && sh tools/report.sh'], files).hazards.includes('output'));
  const unspecified = effect(['sh', '-c', 'cd ui || sh tools/report.sh'], files);
  assert.ok(!unspecified.hazards.includes('output'));
  assert.ok(
    !effect(['sh', '-c', 'cd ui && echo ready; sh tools/report.sh'], files).hazards.includes('output'),
  );
  const cyclic = effect(['sh', 'loop.sh'], { 'loop.sh': 'sh loop.sh' });
  assert.match(cyclic.boundaries.join(' '), /refers back/);
  assert.ok(!effect(['npm', '--workspace', 'other', 'run', 'check'], files).hazards.includes('remove'));
  const pre = JSON.stringify({ scripts: { precheck: 'echo note > before.txt', check: 'echo ok' } });
  assert.ok(effect(['npm', 'run', 'check'], { 'package.json': pre }).hazards.includes('output'));
  assert.ok(
    !effect(['npm', '--ignore-scripts', 'run', 'check'], { 'package.json': pre }).hazards.includes(
      'output',
    ),
  );
  const opaque = effect(['sh', 'usage.sh'], {
    'usage.sh': "cat <<'EXAMPLE'\nrm example.txt\nEXAMPLE\n",
  });
  assert.ok(opaque.review && !opaque.hazards.includes('remove') && opaque.boundaries.length);
  assert.deepEqual(
    shellShape('# heading\n\n echo one \\\n two\nprintf done > summary.txt').steps.map((x) => x.line),
    [3, 5],
  );
});

test('arguments and SQL strings remain data while actual statement effects stay visible', () => {
  const controls = [
    ['sh', '-c', 'echo ready', 'example; rm fixture.txt'],
    ['git', '--no-pager', 'reflog', 'show'],
    ['git', '-C', 'project', 'clean', '-n'],
    ['sqlite3', '-readonly', 'update.sql', "SELECT 'delete'; -- update records\nSELECT 1"],
    ['sqlite3', 'scratch.db', 'EXPLAIN QUERY PLAN UPDATE labels SET value=1'],
    ['psql', '-c', 'EXPLAIN (ANALYZE false) UPDATE labels SET value=1'],
    ['psql', '-c', 'WITH names AS (SELECT 1) SELECT * FROM names FOR UPDATE'],
    ['sqlite3', 'demo.db', 'SELECT "drop" FROM labels'],
    ['npm', 'run', 'show', '--', 'install'],
  ];
  for (const argv of controls) {
    const r = effect(argv);
    assert.ok(r.review);
    assert.ok(
      !r.hazards.some((x) => ['data', 'remove', 'history', 'install'].includes(x)),
      JSON.stringify(argv),
    );
  }
  for (const [argv, hazard] of [
    [['git', '-C', 'docs', 'reset', '--soft', 'HEAD'], 'history'],
    [['git', '-c', 'color.ui=false', 'reflog', 'expire'], 'history'],
    [['sqlite3', '-cmd', 'UPDATE labels SET value=1', 'notes.db'], 'data'],
    [['sqlite3', 'demo.db', "SELECT 'read'; DELETE FROM temp_notes"], 'data'],
    [['psql', '-c', 'WITH old AS (DELETE FROM samples RETURNING *) SELECT * FROM old'], 'data'],
    [['psql', '--command=EXPLAIN ANALYZE UPDATE labels SET value=1'], 'data'],
    [['mysql', '-e', 'UPDATE labels SET value=1'], 'data'],
  ])
    assert.ok(effect(argv).hazards.includes(hazard), JSON.stringify(argv));
});

test('broad-edit checks distinguish rewriting a file from moving blocks or reflowing whitespace', () => {
  const parts = Array.from(
      { length: 120 },
      (_, i) => 'export const rule' + i + ' = chooseRule(' + i + ');',
    ),
    before = parts.join('\n'),
    newText = Array.from(
      { length: 120 },
      (_, i) => 'city/location ' + (i + 19) + ' | longitude latitude',
    ).join('\n');
  assert.equal(editEffects('rules.ts', before, newText).review, true);
  assert.equal(editEffects('rules.ts', before, parts.toReversed().join('\n')).review, false);
  assert.equal(editEffects('rules.ts', before, before.replaceAll(' ', '\n\t')).review, false);
  assert.equal(
    editEffects('rules.ts', before, before.replace('chooseRule(44)', 'customValue(44)')).review,
    false,
  );
  assert.equal(editEffects('tools/check.sh', before, before.replace('44', '45')).review, true);
});

test('provider file approvals describe only the complete set of regular scratch targets', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-permission-scope-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const scratch = path.join(root, 'client');
  await mkdir(scratch);
  await writeFile(path.join(scratch, 'sample'), 'ok');
  assert.deepEqual(clientFileTargets(scratch, [path.join(scratch, 'sample'), 'new/file.txt']), [
    'sample',
    'new/file.txt',
  ]);
  assert.deepEqual(clientFileTargets(scratch, ['sample', path.join(root, 'other')]), []);
  assert.deepEqual(clientFileTargets(scratch, Array(13).fill('sample')), []);
  await link(path.join(scratch, 'sample'), path.join(root, 'another'));
  assert.deepEqual(clientFileTargets(scratch, ['sample']), []);
});

test('command review pins code, image choice, output membership and the refusal across caption changes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-action-source-')),
    file = path.join(root, 'report.sh');
  const ctl = new AbortController(),
    publicEvents = [],
    gate = new ConsentBook(ctl.signal, (b) => publicEvents.push(b)),
    runs = [];
  const id1 = 'sha256:' + 'a'.repeat(64),
    id2 = 'sha256:' + 'b'.repeat(64);
  const project = { snapshot: { origin: root }, run: { resolved: { imageId: id1 } } };
  const wb = new ChatWorkspace({
    project,
    signal: ctl.signal,
    gate,
    run: async (s, argv, cwd, outputs, signal, image) => {
      runs.push({ body: await readFile(path.join(s.root, 'report.sh'), 'utf8'), image });
      return { status: 'completed' };
    },
  });
  t.after(async () => {
    ctl.abort();
    await wb.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await writeFile(file, '# Current review\nprintf hello > report.txt\n');
  const cmd = { argv: ['sh', 'report.sh'], share: [{ file: 'report.txt', caption: 'Report' }] };
  const proposal = await wb.invoke('run_command', cmd);
  assert.deepEqual(proposal.assessment.evidence[0].source, { file: 'report.sh', line: 2 });
  assert.match(proposal.assessment.scope, /report.txt/);
  const explain = (proposal) =>
    wb.invoke('explain_action', {
      proposal,
      what: 'Generate a report.',
      why: 'You asked to inspect this result.',
      effect: 'It writes a report inside the temporary project copy.',
    });
  const approval = explain(proposal.proposal);
  assert.deepEqual(publicEvents[0].evidence, proposal.assessment.evidence);
  assert.equal(runs.length, 0);
  await writeFile(file, 'printf changed > other.txt');
  project.run.resolved.imageId = id2;
  gate.settle(proposal.proposal, true);
  await approval;
  assert.deepEqual(runs, [{ body: '# Current review\nprintf hello > report.txt\n', image: id1 }]);
  const again = await wb.invoke('run_command', cmd);
  const refusal = explain(again.proposal);
  gate.settle(again.proposal, false);
  await refusal;
  await assert.rejects(
    wb.invoke('run_command', { ...cmd, share: [{ file: 'report.txt', caption: 'Updated title' }] }),
    /declined/,
  );
  assert.equal(wb.copies.size, 0);
});

test('execution archive validates the actual bytes transferred for a reviewed command', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-reviewed-copy-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const file = 'report.sh',
    text = 'printf one',
    meta = { size: Buffer.byteLength(text), hash: digest(text), executable: false };
  const snapshot = { root, files: new Map([[file, meta]]) };
  await writeFile(path.join(root, file), text);
  const pack = async () => {
    const chunks = [];
    for await (const chunk of workspaceTar(snapshot, { verifyContents: true }, '', false))
      chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  assert.ok((await pack()).includes(Buffer.from(text)));
  await writeFile(path.join(root, file), 'printf two');
  await assert.rejects(pack(), /no longer matches/);
});
