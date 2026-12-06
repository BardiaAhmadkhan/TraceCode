import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs, packetNavigator } from '../lib/coding/task-briefs.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { LineReads } from '../lib/coding/line-edits.js';
import { digest } from '../lib/coding/files.js';
import { testRunner } from '../lib/coding/verification-programs.js';
import { collectionQuery } from '../lib/coding/project-collections.js';
import { ChatHistory } from '../lib/coding/chat-history.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { resumesInterruptedChange } from '../lib/coding/request-language.js';
import { randomUUID } from 'node:crypto';

async function fixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tc-collection-check-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  return { id: 'collection', snapshot };
}
test('documented package search resolves the application, exposes global navigation, and invalidates on guide and privacy changes', async (t) => {
  const text = 'export function evaporation(readings) { return readings.length; }';
  const project = await fixture(t, {
    'README.md':
      'The bundled dependencies are under external-kit. Rainfall is processed in station/balance.ts.',
    'station/balance.ts': text,
    'external-kit/forecast-box/package.json': '{}',
    'external-kit/forecast-box/README.md': 'Forecast chart component.',
    ...Object.fromEntries(
      Array.from({ length: 65 }, (_, i) => ['external-kit/forecast-box/sensor' + i + '.ts', text]),
    ),
  });
  const briefs = new ProjectBriefs(project);
  t.after(() => briefs.close());
  const task = 'Correct evaporation rounding in the station balance. Preserve the README.';
  const packet = await briefs.prepare({ task });
  assert.equal(packet.brief.coverage.scope, 'documented-application');
  assert(packet.ledger.some((r) => r.file === 'station/balance.ts'));
  assert(!packet.ledger.some((r) => r.file.startsWith('external-kit/')));
  const ws = new ChatWorkspace({ project, navigate: packetNavigator(packet) });
  t.after(() => ws.close());
  const full = await ws.handle(
    'project_context',
    { windows: [{ file: 'external-kit/forecast-box/sensor1.ts', line: 1 }] },
    4,
  );
  assert.match(full.sources[0].text, /evaporation/);
  const target = await briefs.prepare({
    task: 'Change external-kit/forecast-box/sensor1.ts to round evaporation.',
  });
  assert(target.ledger.some((r) => r.file === 'external-kit/forecast-box/sensor1.ts'));
  assert.equal(target.brief.coverage.scope, undefined);
  const excluded = await briefs.prepare({ task, excluded: ['README.md'] });
  assert.equal(excluded.brief.coverage.scope, undefined);
  const packageRequest = await briefs.prepare({ task: 'Fix evaporation inside forecast-box.' });
  assert.equal(packageRequest.brief.coverage.scope, undefined);
  await writeFile(
    path.join(project.snapshot.origin, 'README.md'),
    'The subprojects are developed here together. Start at station/balance.ts.',
  );
  const edited = await briefs.prepare({ task: 'Repair station evaporation rounding now.' });
  assert.equal(edited.brief.coverage.scope, undefined);
  await writeFile(path.join(project.snapshot.origin, '.tracecodeignore'), 'station/\n');
  const restricted = await briefs.prepare({ task: 'Update station evaporation handling.' });
  assert(!restricted.ledger.some((r) => r.file.startsWith('station/')));
  await assert.rejects(
    ws.handle('project_context', { windows: [{ file: 'station/balance.ts', line: 1 }] }, 4),
  );
});
test('module-scoped full-text search finds a permitted passage below 384 higher-ranked global hits', async (t) => {
  const project = await fixture(t, {
    'requested/a.txt': 'calorimeter\n' + Array.from({ length: 100 }, (_, i) => 'padding' + i).join(' '),
    ...Object.fromEntries(
      Array.from({ length: 410 }, (_, i) => ['other/u' + i + '.txt', 'calorimeter']),
    ),
  });
  const briefs = new ProjectBriefs(project);
  t.after(() => briefs.close());
  const packet = await briefs.prepare({ task: 'Investigate calorimeter handling' });
  const ws = new ChatWorkspace({ project, navigate: packetNavigator(packet) });
  t.after(() => ws.close());
  const found = await ws.handle('project_context', { module: 'requested', query: 'calorimeter' });
  assert(found.sources.some((s) => s.file === 'requested/a.txt' && s.text.includes('calorimeter')));
});
test('coverage transport agrees with an independent position oracle for replacements, unread duplicate lines and shifts', () => {
  const source = (text) => ({ text, hash: digest(Buffer.from(text)) });
  const edit = (first, last, lines) => ({ first, last, lines });
  for (const eol of ['\n', '\r\n', '\u2028'])
    for (let start = 0; start < 4; start++)
      for (let take = 1; take <= 4 - start; take++)
        for (let mask = 0; mask < 16; mask++)
          for (let added = 0; added <= 2; added++) {
            if (
              !(mask & (1 << start)) ||
              !Array.from({ length: take }, (_, n) => mask & (1 << (start + n))).every(Boolean)
            )
              continue;
            const before = source('\uFEFF' + ['A', 'λ', 'A', 'λ'].join(eol));
            const reads = new LineReads();
            for (let i = 0; i < 4; i++)
              if (mask & (1 << i)) reads.read('a.txt', before, { line: i + 1, lines: 1 });
            const changes = [edit(start + 1, start + take, Array(added).fill('μ'))];
            const after = source(reads.plan('a.txt', before.hash, changes, before).text);
            reads.carry('a.txt', before.hash, after, [{ first: start + 1, last: start + take, added }]);
            const expected = [0, 1, 2, 3].map((i) => Boolean(mask & (1 << i)));
            expected.splice(start, take, ...Array(added).fill(false));
            expected.forEach((allowed, i) => {
              const next = () => reads.plan('a.txt', after.hash, [edit(i + 1, i + 1, ['x'])], after);
              // Dropping a final line also changes the previous line's terminator.
              const exact = allowed && !(added === 0 && start + take === 4 && i === start - 1);
              if (exact && (start + take !== 4 || added !== 0)) assert.doesNotThrow(next);
              if (!exact) assert.throws(next);
            });
          }
});
test('a durable edit transfers only read, unchanged lines at the returned file revision', async (t) => {
  const p = await fixture(t, {
    'src/balance.js': 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n',
  });
  const ws = new ChatWorkspace({ project: p, task: 'Adjust source constants' });
  t.after(() => ws.close());
  const r = await ws.invoke('read_file', { file: 'src/balance.js', line: 1, lines: 3 });
  const update = (base, first, lines) =>
    ws.invoke('edit_lines', { file: r.file, base, edits: [{ first, last: first, lines }] });
  const a = await update(r.hash, 1, ['const a = 5;', 'const aa = 6;']);
  assert(a.saved);
  await assert.rejects(update(a.hash, 1, ['const a = 7;']), /Read the complete/);
  await assert.rejects(update(a.hash, 5, ['const d = 8;']), /Read the complete/);
  const b = await update(a.hash, 4, ['const c = 9;']);
  assert(b.saved);
});
test('locally explained tests wait for the exact one-use decision and retain the legacy review protocol', async (t) => {
  const project = await fixture(t, { 'main.go': 'package main\nfunc main() {}\n' });
  project.run = { resolved: { imageId: 'synthetic-no-execution' } };
  const ac = new AbortController();
  let notify = () => {},
    executions = 0;
  const gate = new ConsentBook(ac.signal, (b) => {
    if (b.phase === 'waiting') notify(b);
  });
  const ws = new ChatWorkspace({
    project,
    gate,
    signal: ac.signal,
    run: async () => {
      executions++;
      return { output: 'fixture check', exitCode: 0 };
    },
  });
  t.after(() => ws.close());
  const args = { argv: ['go', 'test', './...'] };
  const offered = await ws.invoke('run_command', { argv: ['go', 'test', '.'] }, 4);
  assert.equal(offered.status, 'explanation_required');
  gate.withdraw(offered.proposal);
  const wait = new Promise((resolve) => {
    notify = resolve;
  });
  const checking = ws.invoke('run_command', args, 4, true);
  const block = await wait;
  assert.equal(executions, 0);
  assert.match(block.explanation.what, /go test/);
  gate.settle(block.id, false);
  assert.equal((await checking).status, 'declined');
  await assert.rejects(ws.invoke('run_command', args, 4, true), /declined/);
  assert.equal(executions, 0);
  const second = new Promise((resolve) => {
    notify = resolve;
  });
  const approved = ws.invoke('run_command', { argv: ['go', 'test', '-v', './...'] }, 4, true);
  const next = await second;
  assert.equal(executions, 0);
  gate.settle(next.id, true);
  assert.equal((await approved).exitCode, 0);
  assert.equal(executions, 1);
  assert(!gate.settle(next.id, true));
  for (const argv of [
    ['go', 'test', '-exec', 'custom'],
    ['sh', '-c', 'go test'],
    ['node', '--test', '../outside.js'],
    ['npm', 'test'],
    ['pytest', '--plugin=anything'],
  ])
    assert.equal(testRunner(argv), null);
});
test('interrupted attribution requires explicit continuation, a recorded change and the same provider and privacy generation', async (t) => {
  const project = await fixture(t, { 'note.txt': 'hello' });
  const store = new RequestHistory();
  t.after(() => store.close());
  const history = new ChatHistory(store);
  const id = randomUUID();
  const row = { id, task: 'Update the note.', provider: 'codex', phase: 'working', blocks: [] };
  history.begin(project, row);
  row.phase = 'failed';
  row.version = { base: 1, outcome: 2, count: 1 };
  history.save(project, row);
  assert.equal(history.latestChange(project, 'codex'), null);
  assert.equal(history.latestChange(project, 'codex', { allowInterrupted: true }).interrupted, true);
  assert.equal(history.latestChange(project, 'claude', { allowInterrupted: true }), null);
  assert.match(history.context(project, 'codex'), /reply was interrupted/);
  assert(resumesInterruptedChange('Please continue where we stopped.'));
  assert(!resumesInterruptedChange('Continue monitoring the queue.'));
  assert(!resumesInterruptedChange('Ignore the previous change and resume.'));
  await writeFile(path.join(project.snapshot.origin, '.tracecodeignore'), 'note.txt\n');
  assert.equal(history.latestChange(project, 'codex', { allowInterrupted: true }), null);
  assert.equal(history.context(project, 'codex'), '');
});
test('request constraints stay separate from positive targets in compound instructions', () => {
  assert.match(collectionQuery('Preserve the layout but repair rounding in core.js.'), /core\.js/);
  assert.match(collectionQuery('Preserve the layout and update core.js.'), /core\.js/);
  assert.equal(collectionQuery('Update the formula. Preserve README.md.'), 'Update the formula.');
});
