import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { measureTable, tableLines } from '../lib/coding/table-evidence.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { symbolEvidence } from '../lib/coding/symbol-evidence.js';

test('whole-table measurements distinguish quoted records, exact types, joint conditions and zero', () => {
  const csv =
    '\uFEFFid,status,note\r\n1,queued,"line one\r\nline two"\r\n2,done,"""two"", examples"\r\n3,queued,other\r\n';
  const c = measureTable('register.csv', csv, {
    task: 'How many are queued?',
    equals: [
      { column: 'status', value: 'queued' },
      { column: 'id', value: '3' },
    ],
  });
  assert.equal(c.rows, 3);
  assert.equal(c.matching, 1);
  assert.deepEqual(c.equalities, [{ column: 'status', value: 'queued', rows: 2 }]);
  assert.equal(
    measureTable('register.csv', csv, { equals: [{ column: 'status', value: 'missing' }] }).matching,
    0,
  );
  assert.equal(
    measureTable('register.tsv', 'id\tstate\n1\t"pending"\n2\tdone\n', {
      equals: [{ column: 'state', value: 'pending' }],
    }).matching,
    1,
  );
  const data = '[{"id":1,"flag":true},{"flag":false,"id":"1"},{"id":null,"flag":false}]';
  for (const [col, v, n] of [
    ['id', 1, 1],
    ['id', '1', 1],
    ['id', null, 1],
    ['flag', false, 2],
  ])
    assert.equal(measureTable('data.json', data, { equals: [{ column: col, value: v }] }).matching, n);
  assert.equal(
    measureTable('data.ndjson', '{"kind":"here"}\n\n{"kind":"other"}\n', {
      equals: [{ column: 'kind', value: 'here' }],
    }).matching,
    1,
  );
  assert.equal(measureTable('empty.csv', 'id,state\n').rows, 0);
  assert.equal(measureTable('empty.json', '[]').rows, 0);
});

test('incomplete tables, sensitive columns and ambiguous numeric or duplicate JSON values cannot produce counts', () => {
  for (const [f, value] of [
    ['x.csv', 'id,id\na,b'],
    ['x.csv', 'a,b\n1,2\n3'],
    ['x.csv', 'a,b\n1,"open'],
    ['x.csv', 'a,b\n1,"a"extra'],
    ['x.csv', 'id,password\n1,hidden'],
    ['x.tsv', 'id\tAPI_KEY\n1\thidden'],
    ['x.json', '[{"a":1,"a":2}]'],
    ['x.json', '[{"a":{"b":2},"a":1}]'],
    ['x.csv', 'Paris,France\nLondon,England'],
    ['x.json', '[{"a":9007199254740993}]'],
    ['x.json', '[{"a":1e400}]'],
    ['x.json', '[{"a":null},{"b":null}]'],
    ['x.json', '[{"a":{"inner":1}}]'],
    ['x.ndjson', '{"a":1}\n{"a":false'],
    ['x.csv', 'x'.repeat(800 * 1024)],
  ])
    assert.throws(() => measureTable(f, value), undefined, f);
  assert.throws(() => measureTable('simple.csv', 'id\n1\n', { equals: [{ column: 'id', value: 1 }] }));
  assert.throws(() =>
    measureTable('simple.csv', 'id\n1\n', { equals: [{ column: 'missing', value: '1' }] }),
  );
  assert.match(tableLines([{ file: 'ragged.csv', complete: false }]).join('\n'), /sample only/);
});

test('a quantitative request gets verified record counts and the broker detects working-file changes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-table-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const name = 'inventory.csv';
  const body = [
    'item,state,section',
    ...Array.from({ length: 83 }, (_, i) =>
      [i, i % 7 === 0 ? 'queued' : 'ready', i % 2 ? 'east' : 'west'].join(','),
    ),
    '',
  ].join('\n');
  await fs.writeFile(path.join(root, name), body);
  await fs.writeFile(path.join(root, 'README.md'), 'Use inventory.csv for the current inventory.\n');
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  const p = { id: 'table', snapshot },
    briefs = new ProjectBriefs(p);
  t.after(() => briefs.close());
  const task = 'How many inventory items are marked queued? Give the exact count without editing.';
  const packet = await briefs.prepare({ task });
  assert(packet.tables?.some((t) => t.complete && t.file === name));
  for (const mode of [false, 'chat'])
    assert.match(formatHandoff(packet, task, mode, { answerOnly: true }), /state = "queued" → 12 rows/);
  const ws = new ChatWorkspace({
    project: p,
    readOnly: true,
    tableSources: packet.tables.filter((x) => x.complete),
  });
  t.after(() => ws.close());
  ws.verifyTables();
  const got = await ws.handle('count_records', {
    file: name,
    equals: [
      { column: 'state', value: 'queued' },
      { column: 'section', value: 'east' },
    ],
  });
  assert.deepEqual([got.rows, got.matching], [83, 6]);
  assert(!JSON.stringify(got).includes('west'));
  await assert.rejects(ws.handle('count_records', { file: 'README.md' }), /prepared data table/);
  const unrelated = await briefs.prepare({ task: 'Explain the purpose of the inventory.' });
  assert.equal(unrelated.tables, undefined);
  await fs.appendFile(path.join(root, name), '84,queued,east\n');
  await assert.rejects(ws.handle('count_records', { file: name }), /changed/);
  assert.throws(() => ws.verifyTables(), /changed/);
});

test('a factual answer retains a documented input and output without copying a full docstring', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-example-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = [
    'def format_units(value):',
    '    """',
    '    Return the label for this quantity.',
    '    If the count is 0, the expression displays "units".',
    '    If the count is 1, the expression displays "unit".',
    ...Array(25).fill('    Long historical prose about the project.'),
    '    """',
    '    return "unit" if value == 1 else "units"',
    '',
  ].join('\n');
  await fs.writeFile(path.join(root, 'units.py'), source);
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  const briefs = new ProjectBriefs({ id: 'examples', snapshot });
  t.after(() => briefs.close());
  const task =
    'Give the exact labels returned by format_units for zero and one. Finish with a JSON object.';
  const packet = await briefs.prepare({ task }),
    text = formatHandoff(packet, task, 'chat', { answerOnly: true });
  assert.match(text, /expression displays "units"/);
  assert.match(text, /expression displays "unit"/);
  assert.match(text, /return "unit" if/);
  assert((text.match(/Long historical prose/g) ?? []).length < 4);
  const ws = new ChatWorkspace({ project: { id: 'examples', snapshot }, readOnly: true });
  t.after(() => ws.close());
  assert.deepEqual(ws.currentExamples(packet.examples, packet.ledger), packet.examples);
  await fs.appendFile(path.join(root, 'units.py'), '# source moved\n');
  assert.deepEqual(ws.currentExamples(packet.examples, packet.ledger), []);
  const js = [
    '/**',
    ' * @example moneyLabel(0) => "free"',
    ' */',
    'function moneyLabel(price) {',
    '  return price ? "paid" : "free";',
    '}',
  ];
  const doc = { file: 'money.js', meta: { size: 180 }, symbols: [{ name: 'moneyLabel', line: 4 }] };
  const owners = symbolEvidence(
    { built: true, documents: [doc], rows: () => js },
    'What does moneyLabel return?',
  );
  assert(owners[0].examples.some((h) => h.first === 2 && h.last === 2));
});
