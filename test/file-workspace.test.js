import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { workspace } from './fixtures.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { formatHandoff, readRange } from '../lib/coding/packet-mcp.js';
import { sourceOutline, findInSource } from '../lib/studio/source-outline.js';
import { readerMarks } from '../lib/studio/reader-marks.js';
import { automaticChoice } from '../lib/studio/planner.js';
import { wholeFileRows, requestWords } from '../lib/coding/whole-file.js';
import { browseCapturedPaths } from '../lib/studio/file-search.js';

test('explicit files retain all verified lines for paged reads, respect exclusions and refresh working bytes', async (t) => {
  const files = workspace(t),
    rows = Array.from({ length: 5400 }, (_, i) => '// shipping source record ' + (i + 1));
  rows[3600] = 'export const wharfSurcharge = 42;';
  files.write('fees.js', rows.join('\n'));
  files.write('labels.txt', 'Arrival\nDeparture\n');
  files.write('unrelated.py', 'print("unrelated")');
  const snapshot = await snapshotProject(files.root),
    p = { id: 'file-case', snapshot, targets: [] };
  const briefs = new ProjectBriefs(p),
    manifest = await mkdtemp(path.join(tmpdir(), 'tracecode-verified-file-'));
  try {
    const leaf = (file) => ({ kind: 'file', file, captureHash: snapshot.files.get(file).hash });
    const selection = {
      kind: 'group',
      items: ['fees.js', 'labels.txt'].map((file) => ({ label: file, selection: leaf(file) })),
    };
    const task = 'Explain wharfSurcharge.';
    const packet = await briefs.prepare({ selection, task });
    assert.deepEqual(new Set(packet.wholeFiles), new Set(['fees.js', 'labels.txt']));
    assert.equal(packet.ledger.find((r) => r.file === 'fees.js').last, 5400);
    assert.equal(packet.ledger.find((r) => r.file === 'labels.txt').last, 3);
    assert.ok(!packet.ledger.some((r) => r.file === 'unrelated.py'));
    assert.match(packet.content, /3601 \| export const wharfSurcharge = 42/);
    assert.ok(Buffer.byteLength(packet.content) <= packet.budget);
    assert.match(formatHandoff(packet, task, 'chat'), /complete file, lines 1–5400/);
    const mixed = await briefs.prepare({
      task: 'Explain both items.',
      selection: {
        kind: 'group',
        items: [
          { label: 'First line', selection: { kind: 'source', file: 'fees.js', line: 1 } },
          { label: 'Complete file', selection: leaf('fees.js') },
        ],
      },
    });
    assert.deepEqual(mixed.wholeFiles, ['fees.js']);
    assert.ok(mixed.ledger.some((r) => r.file === 'fees.js' && r.first === 1 && r.last === 5400));
    await writeFile(
      path.join(manifest, packet.id + '.json'),
      JSON.stringify({ root: files.root, packet }),
    );
    const range = { revision: packet.id, file: 'fees.js', first: 4999, last: 4999 };
    assert.match(readRange(manifest, range), /shipping source record 4999/);
    files.write('fees.js', 'export const wharfSurcharge = 51;\n');
    assert.throws(() => readRange(manifest, range), /changed/i);
    const updated = await briefs.prepare({ selection, task });
    assert.match(updated.content, /wharfSurcharge = 51/);
    assert.doesNotMatch(updated.content, /wharfSurcharge = 42/);
    await rm(path.join(files.root, 'fees.js'));
    await assert.rejects(briefs.prepare({ selection, task }), /selected file|no longer available/i);
  } finally {
    await briefs.close();
    await snapshot.close();
    await rm(manifest, { recursive: true, force: true });
  }
});
test('large complete-file selections bound retained display lines while preserving the true total', () => {
  const text = '// line\n'.repeat(20000) + '// rareTarget\n',
    rows = wholeFileRows(text, requestWords('explain rareTarget'), [1]);
  assert.equal(rows.lines.length, 20002);
  assert.equal(rows.preferred, 20001);
  assert.ok(rows.available.length <= 512);
  assert.equal(rows.lines[20000], '// rareTarget');
  assert.equal(rows.lines[13000], undefined);
});
test('reader navigation maps literal searches and headings to authored coordinates', () => {
  const lines = [
    '<html><head><title>Harbour &amp; coast</title></head><body>',
    '<!-- <h1>wrong</h1> -->',
    '<main id="berths"><h1>Arrival <em>times</em></h1>',
    'İ [.test] 𐐀 docks',
    '<h2>𐐀 docks</h2>',
    '</main></body></html>',
  ];
  const outline = sourceOutline('index.html', lines, 360);
  assert.ok(outline.some((o) => o.line === 3 && o.label === 'Arrival times'));
  assert.ok(outline.some((o) => o.label === 'Harbour & coast'));
  assert.ok(!outline.some((o) => o.label === 'wrong'));
  assert.deepEqual(findInSource(lines, '[.test]'), { total: 1, match: { line: 4, column: 3 } });
  assert.equal(findInSource(lines, 'docks', 6).match.line, 4);
  assert.equal(findInSource(lines, 'docks', 3, -1).match.line, 5);
  assert.equal(findInSource(lines, 'missing').total, 0);
  const marks = readerMarks('index.html', lines, 1, 12);
  assert.ok(marks[2].some(([i, j, k]) => k === 'attribute' && lines[2].slice(i, j) === 'id'));
  assert.equal(marks[1][0][2], 'comment');
  const embedded = [
    '<style>body { color: navy; }</style>',
    '<script>const caption = "<button>";</script>',
  ];
  const colored = readerMarks('page.html', embedded, 1, 2);
  assert.ok(colored[0].some(([a, b, k]) => k === 'attribute' && embedded[0].slice(a, b) === 'color'));
  assert.ok(
    colored[1].some(([a, b, k]) => k === 'literal' && embedded[1].slice(a, b) === '"<button>"'),
  );
  const deep = readerMarks('style.css', ['x'.repeat(100000), 'h1 {', '  color: navy;', '}'], 2, 3);
  assert.ok(deep[1].some(([, , kind]) => kind === 'attribute'));
});
test('folder reveal reaches a nested branch beyond the first page and launch tie-breaking is stable', () => {
  const files = new Map(Array.from({ length: 146 }, (_, i) => ['module-' + i + '/src/main.py', {}]));
  const located = browseCapturedPaths(files, { directory: '', reveal: 'module-145/src/main.py' });
  assert.equal(located.offset, 100);
  assert.ok(located.entries.some((e) => e.path === 'module-145'));
  const candidates = ['tools/test', 'warehouse', 'main'].map((name) => ({ name }));
  assert.equal(automaticChoice(candidates, 'Warehouse', (t) => t.name).name, 'warehouse');
  assert.equal(automaticChoice(candidates.reverse(), 'Warehouse', (t) => t.name).name, 'warehouse');
});
