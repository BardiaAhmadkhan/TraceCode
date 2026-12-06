import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { rm, rename, writeFile, mkdir, symlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { workspace, field, pack, sid, span, tid } from './fixtures.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { scanChanges, reviewPage, compareChange, findChange } from '../lib/coding/review-files.js';
import { changeImpact } from '../lib/impact.js';
import { ChangeReview, checkRecording, resolvePick } from '../lib/coding/review.js';
import { Store } from '../lib/store.js';
import { buildSelection } from '../lib/coding/selection.js';
import { clientArgs } from '../lib/coding/providers.js';
import { normalizeSettings } from '../lib/coding/call-settings.js';
import { TerminalInput } from '../lib/coding/terminal-input.js';
import { readerMarks } from '../lib/studio/reader-marks.js';
import { formatHandoff, pasteHandoff } from '../lib/coding/packet-mcp.js';
import { startWorkbench } from '../lib/server.js';
test('Windows Return follows negotiated console input mode and never alters a paste', () => {
  const input = new TerminalInput('win32');
  assert.equal(input.encode('\r'), '\r');
  input.observe('\x1b[?90');
  input.observe('01h');
  assert.match(input.encode('\r'), /13;28;13;1;0;1_/);
  const paste = '\x1b[200~a\rb\x1b[201~';
  assert.equal(input.encode(paste), paste);
  input.observe('\x1b[?9001l');
  assert.equal(input.encode('\r'), '\r');
});

test('source coloring preserves literal text and clipboard requests visibly escape terminal controls', () => {
  const lines = [
    'CREATE TABLE x (name TEXT);',
    "INSERT INTO x VALUES ('SELECT <b>');",
    '-- DROP TABLE x',
  ];
  const marks = readerMarks('schema.sql', lines, 1, 28);
  assert.deepEqual(marks[0][0], [0, 6, 'keyword']);
  const literal = marks[1].find((m) => m[2] === 'literal');
  assert.equal(lines[1].slice(literal[0], literal[1]), "'SELECT <b>'");
  assert.equal(marks[2][0][2], 'comment');
  assert.equal(readerMarks('large.sql', ['x'.repeat(99000)], 1, 28), undefined);
  const packet = { content: '1 | hello\u001b[2J', notes: [] },
    raw = formatHandoff(packet, 'Explain');
  assert.ok(raw.includes('\u001b'));
  const paste = pasteHandoff(packet, 'Explain');
  assert.equal(paste.escaped, 1);
  assert.ok(paste.text.includes('\\u001b'));
  assert.ok(!paste.text.includes('\u001b'));
});
test('desktop review data actions require the private workspace and its same-origin action header', async (t) => {
  const ws = workspace(t);
  const app = await startWorkbench({
    root: ws.root,
    db: ':memory:',
    port: 0,
    desktop: { key: 'test-window', review: async () => ({ complete: true }) },
  });
  t.after(() => app.close());
  const ask = (route, extra) =>
    fetch(app.origin + '/studio-api/review/' + route, {
      method: 'POST',
      headers: {
        origin: app.origin,
        'content-type': 'application/json',
        'x-tracecode-studio': '1',
        ...extra,
      },
      body: '{}',
    });
  assert.equal((await ask('changes', {})).status, 403);
  assert.deepEqual(await (await ask('changes', { 'x-tracecode-desktop': 'test-window' })).json(), {
    complete: true,
  });
  assert.equal(
    (await ask('changes', { 'x-tracecode-desktop': 'test-window', origin: 'http://other.invalid' }))
      .status,
    403,
  );
  assert.equal((await ask('start', { 'x-tracecode-desktop': 'test-window' })).status, 403);
});

async function project(t, data) {
  const cleanup = [],
    lifetime = { after: (fn) => cleanup.unshift(fn) };
  t.after(async () => {
    for (const f of cleanup) await f();
  });
  const folder = workspace(lifetime);
  for (const [f, text] of Object.entries(data)) folder.write(f, text);
  const snapshot = await snapshotProject(folder.root);
  lifetime.after(() => snapshot.close());
  const archiveFolder = workspace(lifetime);
  const store = new Store({
    root: folder.root,
    db: path.join(archiveFolder.root, 'recordings.sqlite'),
  });
  lifetime.after(() => store.close());
  return {
    id: 'project',
    snapshot,
    archive: { store },
    run: { id: 'preview', interactions: [] },
    lifetime,
  };
}
function record(
  p,
  n,
  feature,
  { file = 'ui.ts', line = 2, childFeature, childFile, childLine = 2, status } = {},
) {
  const id = tid(n);
  const at = (f, l) => [
    field('code.file.path', f),
    field('code.line.number', l),
    field('code.column.number', 1),
    field('tracecode.source.sha256', p.snapshot.files.get(f).hash),
  ];
  const changes = [
    span(1, {
      traceId: id,
      name: 'Click button',
      attributes: [
        field('tracecode.layer', 'ui'),
        field('tracecode.feature', feature),
        ...at(file, line),
      ],
    }),
  ];
  if (childFile)
    changes.push(
      span(2, {
        traceId: id,
        parentSpanId: sid(1),
        name: 'Call service',
        kind: 2,
        attributes: [
          field('tracecode.layer', 'server'),
          ...(childFeature ? [field('tracecode.feature', childFeature)] : []),
          ...at(childFile, childLine),
          ...(status ? [field('http.response.status_code', status)] : []),
        ],
        status: { code: status >= 400 ? 2 : 1 },
      }),
    );
  p.archive.store.ingest(pack(changes));
  p.run.interactions.unshift(id);
  return id;
}
test('working changes find exact content moves, binary and empty edits and preserve duplicate ambiguities', async (t) => {
  const p = await project(t, {
    'ui.ts': 'one\ntwo\nthree\n',
    'left.txt': 'move',
    'a.txt': 'same',
    'b.txt': 'same',
    'asset.bin': Buffer.from([0, 1, 2]),
    gone: 'gone',
  });
  const root = p.snapshot.origin;
  await rename(path.join(root, 'left.txt'), path.join(root, 'right.txt'));
  await rename(path.join(root, 'a.txt'), path.join(root, 'c.txt'));
  await rm(path.join(root, 'b.txt'));
  await rm(path.join(root, 'gone'));
  await writeFile(path.join(root, 'empty'), '');
  await writeFile(path.join(root, 'asset.bin'), Buffer.from([0, 1, 3]));
  await writeFile(path.join(root, 'ui.ts'), 'one\nnew\nthree\n');
  await writeFile(path.join(root, '.env'), 'unused');
  await mkdir(path.join(root, 'node_modules'));
  await writeFile(path.join(root, 'node_modules', 'x'), 'x');
  const db = new DatabaseSync(path.join(root, 'inventory.db'));
  db.exec('CREATE TABLE x(id)');
  db.close();
  const scan = scanChanges(p.snapshot);
  assert.deepEqual(scan.counts, { modified: 2, added: 2, deleted: 3, moved: 1 });
  assert.equal(scan.coverage.databases, 1);
  const moved = findChange(scan, scan.id, 'right.txt');
  assert.equal(moved.from, 'left.txt');
  assert.equal(compareChange(p.snapshot, moved).format, 'identical');
  const detail = compareChange(p.snapshot, findChange(scan, scan.id, 'ui.ts'));
  assert.deepEqual(detail.edits, [{ first: 2, last: 2 }]);
  assert.equal(detail.plus, 1);
  assert.equal(detail.minus, 1);
  assert.equal(compareChange(p.snapshot, findChange(scan, scan.id, 'asset.bin')).format, 'binary');
  assert.equal(reviewPage(scan, { kind: 'added', search: 'empty' }).matching, 1);
  assert.throws(() => findChange(scan, 'old', 'ui.ts'), /review has changed/);
  await writeFile(path.join(root, 'ui.ts'), 'another edit');
  assert.throws(
    () => compareChange(p.snapshot, findChange(scan, scan.id, 'ui.ts')),
    /changed after this scan/,
  );
});
test('a directory replaced by a link is not reported as deleted and generated directories follow the capture rules', async (t) => {
  const p = await project(t, {
    'src/a.ts': 'export const a=1;',
    'Cargo.toml': '',
    'target/old': 'build',
  });
  const outside = workspace(t);
  outside.write('never-read.ts', 'out of scope');
  await rm(path.join(p.snapshot.origin, 'src'), { recursive: true });
  await symlink(
    outside.root,
    path.join(p.snapshot.origin, 'src'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const scan = scanChanges(p.snapshot);
  assert.equal(scan.changes.length, 0);
  assert.ok(scan.coverage.skipped > 0);
});
test('feature impact requires matching source revision, nearest rooted feature and actual old line overlap', async (t) => {
  const p = await project(t, { 'ui.ts': 'a\nb\nc', 'service.ts': 'a\nb\nc' });
  const root = record(p, 1, 'action.save', { childFile: 'service.ts' });
  record(p, 2, 'action.other', {
    childFile: 'service.ts',
    childFeature: 'internal.worker',
    childLine: 3,
  });
  const hash = p.snapshot.files.get('service.ts').hash;
  const features = changeImpact(
    p.archive.store,
    'service.ts',
    hash,
    [{ first: 2, last: 2 }],
    p.run.interactions,
  ).features;
  assert.equal(features.find((f) => f.feature === 'action.save').checkTraceId, root);
  assert.equal(features.find((f) => f.feature === 'action.save').editedLineSpans, 1);
  assert.equal(features.find((f) => f.feature === 'internal.worker').checkTraceId, undefined);
  assert.equal(features.find((f) => f.feature === 'internal.worker').editedLineSpans, undefined);
  assert.equal(changeImpact(p.archive.store, 'service.ts', '0'.repeat(64), [], []).features.length, 0);
  const picked = resolvePick(p, {
    run: 'preview',
    src: {
      file: 'ui.ts',
      line: 2,
      column: 1,
      hash: p.snapshot.files.get('ui.ts').hash,
      label: 'Save',
      feature: 'action.save',
    },
  });
  assert.equal(picked.selection.traceId, root);
  const noFeature = resolvePick(p, {
    run: 'preview',
    src: { file: 'ui.ts', line: 2, column: 1, hash: p.snapshot.files.get('ui.ts').hash, label: 'Save' },
  });
  assert.equal(noFeature.selection.kind, 'source');
});
test('recheck waits for a new matching root click and updates the same recording with late spans', async (t) => {
  const p = await project(t, { 'ui.ts': 'a\nb\n', 'service.ts': 'a\nb\n' });
  const before = record(p, 1, 'action.save', { childFile: 'service.ts', status: 201 });
  p.run = { id: 'new', interactions: [] };
  const check = { project: p.id, run: 'new', feature: 'action.save', before };
  record(p, 2, 'different.action');
  assert.equal(checkRecording(p, check).phase, 'waiting');
  const after = record(p, 3, 'action.save');
  let result = checkRecording(p, check);
  assert.equal(result.after, after);
  assert.equal(result.paths.removed, 1);
  record(p, 3, 'action.save', { childFile: 'service.ts', status: 500 });
  result = checkRecording(p, check);
  assert.equal(result.current.errors, 1);
  assert.deepEqual(result.current.responses, [[500, 1]]);
  assert.equal(result.paths.changed, 1);
  assert.equal(checkRecording({ ...p, id: 'other' }, check), null);
});
test('review worker only returns the selected file and rejects outdated review identities', async (t) => {
  const p = await project(t, { 'ui.ts': 'a\nb\n' });
  record(p, 1, 'checkout');
  await writeFile(path.join(p.snapshot.origin, 'ui.ts'), 'a\nc\n');
  const review = new ChangeReview(p);
  p.lifetime.after(() => review.close());
  const page = await review.call('changes', {});
  const d = await review.call('change', {
    id: page.id,
    file: 'ui.ts',
    interactions: p.run.interactions,
  });
  assert.equal(d.features[0].feature, 'checkout');
  const prep = await review.call('prepare', {
    id: page.id,
    file: 'ui.ts',
    feature: 'checkout',
    trace: tid(1),
    interactions: p.run.interactions,
  });
  assert.equal(prep.expected[0].file, 'ui.ts');
  await review.call('changes', {});
  await assert.rejects(review.call('change', { id: page.id, file: 'ui.ts' }), /review has changed/);
});
test('source scope and real client arguments honor per-task settings and leave provider defaults alone', async (t) => {
  const p = await project(t, {
    'ui.ts': "import {price} from './value.js';\nexport function show(){return price();}\n",
    'value.ts': 'export const price=()=>1;\n',
  });
  const direct = buildSelection(p, { kind: 'source', file: 'ui.ts', line: 2 }, 4096, 'direct');
  assert.deepEqual([...new Set(direct.ledger.map((r) => r.file))], ['ui.ts']);
  assert.ok(
    buildSelection(p, { kind: 'source', file: 'ui.ts', line: 2 }).ledger.some(
      (r) => r.file === 'value.ts',
    ),
  );
  const cap = {
    modes: [['default'], ['readonly'], ['plan']],
    models: [{ id: 'chosen', efforts: ['low', 'high'] }],
    efforts: ['medium', 'high', 'max'],
    customModel: true,
  };
  assert.throws(() => normalizeSettings({ model: 'chosen', effort: 'max' }, cap), /effort/);
  assert.throws(() => normalizeSettings({ model: '--flag' }, cap), /model ID/);
  const s = normalizeSettings({ mode: 'readonly', model: 'chosen', effort: 'high' }, cap);
  const cli = clientArgs('codex', 'task', 'dir', 'rev', s);
  assert.ok(
    cli.includes('read-only') &&
      cli.includes('model_reasoning_effort="high"') &&
      cli.includes('chosen'),
  );
  const plan = clientArgs('codex', 'task', 'dir', 'rev', { ...s, mode: 'plan' });
  assert.ok(plan.includes('plan_mode_reasoning_effort="high"'));
  assert.ok(!plan.includes('--'));
  assert.ok(!clientArgs('codex', 'task', 'dir', 'rev').includes('--model'));
  const claude = clientArgs('claude', 'task', 'dir', 'rev', {
    mode: 'plan',
    model: 'sonnet',
    effort: 'high',
  });
  assert.deepEqual(claude.slice(0, 6), [
    '--model',
    'sonnet',
    '--effort',
    'high',
    '--permission-mode',
    'plan',
  ]);
});
