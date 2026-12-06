import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { interpretTask, readOnlyRequest, evidenceQuery } from '../lib/coding/task-intent.js';
import { matchRecording } from '../lib/coding/recording-match.js';
import { requestDelivery } from '../lib/coding/packet-mcp.js';
async function setup(t, files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-versions-test-')),
    root = path.join(dir, 'working'),
    state = path.join(dir, 'state');
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await mkdir(root);
  for (const [f, data] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), data);
  }
  const snapshot = await snapshotProject(root);
  cleanup.push(() => snapshot.close());
  return { cleanup, dir, root, state, p: { id: 'fixture', snapshot, targets: [] } };
}
test('local evidence routing combines actual context, honors constraints, and separates a question from permission to edit', () => {
  for (const [text, ctx, intent] of [
    [
      'Make this easier to read, leave the database unchanged.',
      { selection: { kind: 'relation' } },
      'visual',
    ],
    ['Help with this', { selection: { kind: 'relation' } }, 'backend'],
    ['It spins forever after I press the button', {}, 'diagnose'],
    ['Why am I charged twice?', {}, 'diagnose'],
    ['Improve this', { selection: { kind: 'source', file: 'ui/theme.scss' } }, 'visual'],
    ['Make it better', {}, 'general'],
    ['Make this bigger', { appearance: { tag: 'button' } }, 'visual'],
  ])
    assert.equal(interpretTask(text, 'auto', ctx).intent, intent, text);
  const mix = interpretTask('Fix the contrast and the slow database query');
  assert.ok(mix.visual && mix.runtime);
  assert.equal(
    interpretTask('Just change this label', 'auto', { selection: { kind: 'source' } }).selectedOnly,
    true,
  );
  assert.doesNotMatch(evidenceQuery('Fix the padding without touching the database.'), /database/);
  for (const q of [
    'Explain the handler',
    'Why does this take so long?',
    'Plan only.',
    'Investigate without editing any files.',
  ])
    assert.equal(readOnlyRequest(q), true, q);
  for (const q of [
    'Change the label without changing the database.',
    'Fix the contrast; no changes to the API.',
    'Explain the failure and fix it.',
    'Make the label say “Why is this slow?”',
  ])
    assert.equal(readOnlyRequest(q), false, q);
});
test('recording matching abstains on ambiguous controls and selects a failed attempt for diagnosis', () => {
  const rows = [
    { feature: 'parcel.reserve', name: 'Reserve parcel', traceId: 'ok' },
    { feature: 'parcel.reserve', name: 'Reserve parcel', traceId: 'fail', failed: true },
    { feature: 'parcel.cancel', name: 'Cancel parcel', traceId: 'other' },
  ];
  assert.equal(matchRecording('Why does Reserve parcel freeze?', rows, true).traceId, 'fail');
  assert.equal(matchRecording('Walk me through parcel.reserve', rows).traceId, 'ok');
  assert.equal(matchRecording('Change the parcel button', rows), null);
  assert.equal(
    matchRecording('reserve parcel', [
      ...rows,
      { feature: 'parcel.reserve', name: 'Reserve parcel', file: 'other.ts' },
    ]),
    null,
  );
});
test('a local label excludes imported implementation while a real data request follows it; measured context is bounded', async (t) => {
  const { p, cleanup } = await setup(t, {
    'ui.ts':
      "import { saveOrder } from './data';\nexport function render(){return 'Pay' + saveOrder()}\n",
    'data.ts':
      'export function saveOrder(){\n' +
      Array.from({ length: 245 }, (_, i) => '  // transaction field ' + i + ' ' + 'x'.repeat(52)).join(
        '\n',
      ) +
      '\n return 1;\n}',
  });
  const b = new ProjectBriefs(p);
  cleanup.push(() => b.close());
  const selection = { kind: 'source', file: 'ui.ts', line: 2 };
  const tiny = await b.prepare({ task: 'Just change this label to Pay now', selection });
  assert.equal(tiny.scope, 'direct');
  assert.equal(tiny.metrics.files, 1);
  assert.ok(tiny.budget < 4096);
  const deep = await b.prepare({ task: 'Fix the database transaction in saveOrder', selection });
  assert.ok(deep.ledger.some((x) => x.file === 'data.ts'));
  assert.ok(deep.budget > tiny.budget);
  assert.ok(deep.metrics.bytes <= deep.budget);
  assert.equal(requestDelivery(tiny, 'Change the label', true), 'paste');
  assert.equal(requestDelivery(deep, 'Fix saveOrder', true), 'mcp');
  assert.equal(requestDelivery(tiny, 'Change the label'), 'mcp');
  assert.equal(
    requestDelivery(
      { ...tiny, brief: { ...tiny.brief, reference: { name: 'a.png' } } },
      'Change it',
      true,
    ),
    'mcp',
  );
});
const page = (word) => '<!doctype html><title>Checkout</title><button>' + word + '</button>';
function html(origin) {
  const url = new URL(origin);
  return new Promise((resolve, reject) =>
    http
      .get({ hostname: '127.0.0.1', port: url.port, path: '/', headers: { host: url.host } }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => resolve(s));
      })
      .on('error', reject),
  );
}
async function ready(store, pair) {
  for (let i = 0; i < 180; i++) {
    const v = store.state(pair.id);
    if (Object.values(v.sides).every((s) => s.status === 'running' || s.error)) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('Comparison did not start');
}
test('request history survives restart, deduplicates content, separates earlier edits, and runs two immutable website versions', async (t) => {
  const { root, state, p, cleanup } = await setup(t, {
    'index.html': page('Pay'),
    'brand.txt': 'acme',
  });
  let store = new ProjectVersions(p, state, 'http://127.0.0.1:31019');
  cleanup.push(() => store.close());
  const initial = await store.list(false);
  assert.deepEqual(await store.list(false, initial.generation), {
    generation: initial.generation,
    unchanged: true,
  });
  await writeFile(path.join(root, 'brand.txt'), 'Local note');
  const beginning = await store.work('begin', {
    id: 'a',
    task: 'Make the checkout button clearer',
    provider: 'codex',
  });
  assert.equal(beginning.base, 2);
  await writeFile(path.join(root, 'index.html'), page('Place order'));
  await mkdir(path.join(root, '.qa'));
  await writeFile(path.join(root, '.qa', 'after.png'), Buffer.from([0, 1, 2]));
  const finish = await store.work('finish', {
    id: 'a',
    phase: 'reported',
    report: { summary: 'Changed the button', checks: ['Viewed checkout'] },
  });
  assert.equal(finish.count, 2);
  assert.equal(finish.outcome, 3);
  const updated = await store.list(false, initial.generation);
  assert.ok(updated.generation > initial.generation);
  assert.deepEqual(updated.workingVersions, [3]);
  assert.equal(updated.requests[0].outcome, 3);
  assert.deepEqual(await store.list(false, updated.generation), {
    generation: updated.generation,
    unchanged: true,
  });
  const changes = await store.work('diff', { left: 2, right: 3 });
  assert.deepEqual(
    changes.rows.map((r) => r.file),
    ['index.html', '.qa/after.png'],
  );
  assert.equal(changes.support, 1);
  assert.match(
    (await store.work('diff', { left: 2, right: 3, file: 'index.html' })).lines.join('\n'),
    /\+.*Place order/,
  );
  await store.work('begin', { id: 'b', task: 'One more word', provider: 'claude', parent: 'a' });
  const noChange = await store.work('finish', { id: 'b', phase: 'reported' });
  assert.equal(noChange.base, noChange.outcome);
  await store.work('reviewed', { id: 'a', version: 3 });
  await assert.rejects(store.work('reviewed', { id: 'a', version: 1 }), /newer version/);
  await store.close();
  store = new ProjectVersions(p, state, 'http://127.0.0.1:31019');
  const list = await store.list(false);
  assert.equal(list.requests.find((r) => r.id === 'a').reviewed, 3);
  assert.equal(list.requests.find((r) => r.id === 'b').parent, 'a');
  assert.deepEqual(
    list.versions.map((v) => v.kind),
    ['request', 'other', 'original'],
  );
  await writeFile(path.join(root, 'index.html'), page('Unrelated later edit'));
  const pair = await ready(store, await store.startPair(1, 3));
  assert.notEqual(pair.sides.left.preview, pair.sides.right.preview);
  assert.match(await html(pair.sides.left.preview), />Pay</);
  assert.match(await html(pair.sides.right.preview), />Place order</);
  await store.stopPair(pair.id);
  assert.match(await readFile(path.join(root, 'index.html'), 'utf8'), /Unrelated later edit/);
  const [bucket] = await readdir(path.join(state, 'versions'));
  const db = new DatabaseSync(path.join(state, 'versions', bucket, 'versions.sqlite'), {
    readOnly: true,
  });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM blobs').get().n, 5);
  } finally {
    db.close();
  }
});
test('overlapping requests share an explicitly labelled checkpoint and both SQLite versions query their own data', async (t) => {
  const { root, state, p, cleanup } = await setup(t, {
    'schema.sql':
      "CREATE TABLE plans(id INTEGER PRIMARY KEY,name TEXT); INSERT INTO plans VALUES(1,'Starter');",
  });
  const a = new ProjectVersions(p, state, 'http://127.0.0.1:31220'),
    b = new ProjectVersions(p, state, 'http://127.0.0.1:31220');
  cleanup.push(async () => {
    await Promise.all([a.close(), b.close()]);
  });
  await a.work('begin', { id: 'a', task: 'Rename the plan', provider: 'codex' });
  await b.work('begin', { id: 'b', task: 'Check plan names', provider: 'claude' });
  await writeFile(
    path.join(root, 'schema.sql'),
    "CREATE TABLE plans(id INTEGER PRIMARY KEY,name TEXT); INSERT INTO plans VALUES(1,'Team');",
  );
  await Promise.all([
    a.work('finish', { id: 'a', phase: 'reported' }),
    b.work('finish', { id: 'b', phase: 'closed' }),
  ]);
  const list = await a.list(false);
  assert.equal(list.versions[0].kind, 'shared');
  assert.ok(list.requests.every((r) => r.outcome === 2));
  const pair = await ready(a, await a.startPair(1, 2));
  for (const [side, value] of [
    ['left', 'Starter'],
    ['right', 'Team'],
  ]) {
    const table = pair.sides[side].tables[0];
    const data = await a.rows({ pair: pair.id, side, table: table.id });
    assert.equal(data.rows[0][1], value);
  }
  await a.stopPair(pair.id);
});

test('working status matches saved contents across swaps, restored checkpoints and external changes without adding history', async (t) => {
  const { root, state, p, cleanup } = await setup(t, { 'value.txt': 'one' });
  const store = new ProjectVersions(p, state, 'http://127.0.0.1');
  cleanup.push(() => store.close());
  assert.deepEqual((await store.list(true)).workingVersions, [1]);
  await writeFile(path.join(root, 'value.txt'), 'two');
  assert.deepEqual((await store.list(true)).workingVersions, [2]);
  await writeFile(path.join(root, 'value.txt'), 'three');
  assert.deepEqual(await store.work('workingVersions', { force: true }), []);
  assert.equal((await store.list(false)).versions.length, 2);
  await writeFile(path.join(root, 'value.txt'), 'two');
  assert.deepEqual(await store.work('workingVersions', { force: true }), [2]);
  const same = await store.work('restorePlan', { version: 2 });
  assert.equal(same.count, 0);
  assert.equal(same.token, null);
  await assert.rejects(store.work('restoreApply', { token: same.token }), /review again/);
  const target = await store.work('restorePlan', { version: 1 });
  const restored = await store.work('restoreApply', { token: target.token });
  assert.deepEqual(await store.work('workingVersions', { force: true }), [restored.version, 1]);
  assert.deepEqual((await store.list(true)).workingVersions, [restored.version, 1]);
  await writeFile(path.join(root, 'other.md'), 'an independent edit');
  assert.deepEqual(await store.work('workingVersions', { force: true }), []);
  assert.equal((await store.list(false)).versions.length, 3);
});

test('saved comparison counts and report links cover the entire version pair across pages', async (t) => {
  const { root, state, p, cleanup } = await setup(t, {
    'original.txt': 'before',
    'removed.txt': 'old',
  });
  const versions = new ProjectVersions(p, state, '');
  cleanup.push(() => versions.close());
  await versions.list(false);
  await versions.work('begin', {
    id: 'paginated',
    task: 'Update the reference collection.',
    provider: 'codex',
  });
  for (let i = 0; i < 84; i++)
    await writeFile(path.join(root, 'page-' + String(i).padStart(2, '0') + '.txt'), 'new');
  await writeFile(path.join(root, 'original.txt'), 'after');
  await rm(path.join(root, 'removed.txt'));
  const r = await versions.work('finish', { id: 'paginated', phase: 'reported' });
  const pair = { left: r.base, right: r.outcome };
  const report = await versions.work('diff', {
    ...pair,
    references: ['page-83.txt', 'absent.txt', 'unrelated/page-83.txt'],
  });
  assert.deepEqual(report.kinds, { Added: 84, Edited: 1, Removed: 1 });
  assert.equal(report.rows.length, 80);
  assert.deepEqual(report.references, [{ file: 'page-83.txt', offset: 80 }]);
  const tail = await versions.work('diff', { ...pair, offset: 80 });
  assert.deepEqual(tail.kinds, report.kinds);
  assert(tail.rows.some((row) => row.file === 'page-83.txt'));
  assert.deepEqual((await versions.work('diff', { left: pair.right, right: pair.left })).kinds, {
    Added: 1,
    Edited: 1,
    Removed: 84,
  });
});
