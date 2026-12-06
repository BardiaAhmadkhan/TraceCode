import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chooseChecks } from '../lib/reasoning/check-plan.js';
import { changeSites } from '../lib/reasoning/change-sites.js';
import { projectEvidence, reasoningLines } from '../lib/reasoning/project-context.js';
import { sourceEvidence } from '../lib/reasoning/source-evidence.js';
import { query } from '../lib/queries.js';
import { WorkflowRecorder } from '../lib/studio/workflow.js';
import { WorkflowArchive } from '../lib/studio/workflow-archive.js';
import { field, memory, pack, sid, span, tid } from './fixtures.js';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const content = 'function charge(){\n  return 12;\n}\n';
const root = (trace, id, name, extra = []) =>
  span(id, {
    traceId: tid(trace),
    name,
    attributes: [field('tracecode.layer', 'ui'), field('tracecode.feature', name), ...extra],
  });
const point = (
  trace,
  id,
  parent,
  { file = 'price.js', line = 2, column, body = content, name = 'Calculate total', extra = [] } = {},
) =>
  span(id, {
    traceId: tid(trace),
    parentSpanId: sid(parent),
    name,
    attributes: [
      field('code.file.path', file),
      field('code.line.number', line),
      field('tracecode.source.sha256', sha(body)),
      ...(column ? [field('code.column.number', column)] : []),
      ...extra,
    ],
  });
const site = (file, body, line) => ({ file, current: { hash: sha(body), first: line, last: line } });
const retain = (store, ...spans) => store.ingest(pack(spans));
function geometry(edits) {
  const from = new Map(),
    to = new Map(),
    buffers = new Map();
  const items = edits.map(([file, old, next, support]) => {
    for (const [text, manifest] of [
      [old, from],
      [next, to],
    ])
      if (text != null) {
        const bytes = Buffer.from(text),
          hash = sha(bytes);
        buffers.set(hash, bytes);
        manifest.set(file, [hash, bytes.length, 0]);
      }
    return { file, support };
  });
  return changeSites(items, from, to, (hash) => buffers.get(hash));
}
test('check selection optimizes actual run coverage, with independent exhaustive oracles', () => {
  const solve = (sets, k) => {
    const actions = sets.map((s, i) => ({
      traceId: tid(i + 1),
      rootSpanId: sid(1),
      label: 'Same button',
      paths: s.map((site) => ({ site })),
    }));
    return chooseChecks(actions, 6, k);
  };
  const matrix = [
    [0, 1, 2, 3],
    [0, 1, 4],
    [2, 3, 5],
  ];
  assert.deepEqual(
    solve(matrix, 2).checks.map((c) => c.traceId),
    [tid(2), tid(3)],
  );
  let seed = 853;
  for (let n = 0; n < 70; n++) {
    const sets = Array.from({ length: 7 }, () =>
      Array.from({ length: 6 }, (_, j) => j).filter(
        () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 28 < 6,
      ),
    );
    const limit = (n % 4) + 1,
      result = solve(sets, limit);
    let max = 0,
      min = 0;
    for (let mask = 1; mask < 128; mask++) {
      const selected = sets.filter((_, i) => mask & (1 << i));
      if (selected.length > limit) continue;
      const size = new Set(selected.flat()).size;
      if (size > max || (size === max && selected.length < min)) {
        max = size;
        min = selected.length;
      }
    }
    assert.equal(result.covered.length, max);
    assert.equal(result.checks.length, min);
  }
});
test('an exact source revision and optional column select a rooted execution; orphan and cycle abstain', (t) => {
  const { store, write } = memory(t);
  write('price.js', content);
  retain(
    store,
    root(1, 1, 'Reserve'),
    point(1, 2, 1, { column: 3 }),
    root(1, 4, 'Refund'),
    point(1, 5, 4, { column: 7 }),
    point(2, 2, 1),
    point(3, 3, 4),
    point(3, 4, 3),
  );
  const lookup = (opts = {}) => query('explain_source', store, { file: 'price.js', line: 2, ...opts });
  assert.deepEqual(
    lookup({ column: 3 }).checks.map((c) => c.label),
    ['Reserve'],
  );
  assert.deepEqual(lookup({ column: 4 }).actions, []);
  const line = lookup();
  assert.deepEqual(new Set(line.actions.map((a) => a.label)), new Set(['Reserve', 'Refund']));
  assert.deepEqual(line.coverage.withheld, ['cycle', 'missing parent']);
  retain(store, root(2, 1, 'Late parent'));
  assert.ok(lookup().actions.some((a) => a.label === 'Late parent'));
  write('price.js', content + '// changed\n');
  assert.equal(lookup().coverage.witnessed, 0);
  assert.equal(lookup({ sourceHash: sha(content) }).coverage.witnessed, 1);
  assert.throws(() => lookup({ line: 0 }));
  assert.throws(() => lookup({ sourceHash: 'not-a-digest' }));
  assert.throws(() => lookup({ file: '../outside.js' }));
});
test('reverse traversal crosses a single explicit delivery and withholds mixed, missing or legacy inputs', (t) => {
  const { store, write } = memory(t);
  write('price.js', content);
  const producer = span(2, { traceId: tid(1), parentSpanId: sid(1), kind: 4, name: 'Queue booking' });
  const ref = { traceId: tid(1), spanId: sid(2) };
  const consume = (trace, links, extra = {}) =>
    span(1, { traceId: tid(trace), kind: 5, links, name: 'Handle booking', ...extra });
  retain(
    store,
    root(1, 1, 'Book room'),
    producer,
    consume(2, [ref]),
    point(2, 2, 1, { extra: [field('db.statement', 'private database value')] }),
    consume(3, [ref, { traceId: tid(9), spanId: sid(2) }]),
    point(3, 2, 1),
    consume(4, [ref], { attributes: [field('messaging.batch.message_count', 4)] }),
    point(4, 2, 1),
    consume(5, []),
    point(5, 2, 1),
  );
  const lookup = () => sourceEvidence(store, [site('price.js', content, 2)]);
  const result = lookup(),
    action = result.actions[0],
    p = action.paths[0];
  assert.equal(result.actions.length, 1);
  assert.equal(action.label, 'Book room');
  assert.deepEqual(p.steps, ['parent', 'delivery', 'parent']);
  assert.deepEqual(
    p.nodes.map((i) => result.operations[i].name),
    ['Book room', 'Queue booking', 'Handle booking', 'Calculate total'],
  );
  assert.deepEqual(result.coverage.withheld, ['shared input', 'unverified delivery']);
  assert.doesNotMatch(JSON.stringify(result), /private database value/);
  store.sql.prepare('UPDATE spans SET capture=2 WHERE trace=? AND id=?').run(tid(2), sid(1));
  assert.equal(lookup().actions.length, 0);
});
test('workflow receipts require matching root identity and start; ambiguous recordings never leak sibling files', (t) => {
  const { store, write } = memory(t);
  write('price.js', content);
  const id = '2181d420-524f-4191-b3c9-5ed202532a62',
    attr = [field('tracecode.workflow.id', id)],
    entry = root(1, 1, 'Reserve', attr);
  retain(store, entry, point(1, 2, 1), root(1, 4, 'Issue refund'), point(1, 5, 4, { line: 1 }));
  const receipt = {
    id,
    steps: [{ traceId: tid(1), label: 'Reserve room', start: entry.startTimeUnixNano }],
    selection: { kind: 'workflow', id, traceIds: [tid(1)] },
  };
  const archive = new WorkflowArchive(store.sql);
  archive.save(receipt);
  const lookup = () => sourceEvidence(store, [site('price.js', content, 2)]);
  assert.equal(lookup().checks[0].workflow.step, 1);
  const review = (r) =>
    WorkflowRecorder.review(r, (traceId) => query('get_trace', store, { traceId })).steps[0];
  assert.equal(review(receipt).operations, 2);
  const stale = { ...receipt, steps: [{ ...receipt.steps[0], start: '1' }] };
  assert.equal(review(stale).available, false);
  retain(store, root(1, 8, 'Other root with tag', attr));
  assert.ok(review(receipt).ambiguous);
  assert.equal(review(receipt).operations, 0);
  assert.equal(lookup().checks[0].workflow, undefined);
});
test('common-line edits distinguish adjacent controls and omit protected or unreadable source', (t) => {
  const { store, write } = memory(t);
  const a = '<main><button id="a">Pay</button><button id="b">Pay</button></main>\n',
    b = a.replace('id="b">Pay', 'id="b">Save');
  const columns = [a.indexOf('<button') + 1, a.lastIndexOf('<button') + 1];
  write('view.html', a);
  retain(
    store,
    ...columns.flatMap((column, i) => [
      root(i + 1, 1, i ? 'Second' : 'First'),
      point(i + 1, 2, 1, { file: 'view.html', line: 1, column, body: a }),
    ]),
  );
  const basis = geometry([
    ['view.html', a, b],
    ['.claude/settings.js', content, 'other'],
    ['logo.png', '1', '2'],
    ['.qa/sample.png', null, '123', true],
  ]);
  assert.equal(basis.analyzedFiles, 1);
  assert.equal(basis.omittedFiles, 2);
  assert.equal(basis.supportingFiles, 1);
  const report = sourceEvidence(store, basis.sites);
  assert.deepEqual(
    report.checks.map((c) => c.label),
    ['Second'],
  );
  assert.equal(report.coverage.earlierOnly, 1);
  write('view.html', b);
  retain(
    store,
    root(3, 1, 'Second after edit'),
    point(3, 2, 1, { file: 'view.html', line: 1, column: columns[1], body: b }),
  );
  const again = sourceEvidence(store, basis.sites);
  assert.equal(again.coverage.matchedBySide.after, 1);
  assert.equal(again.coverage.earlierOnly, 0);
});
test('files share the edit-site budget before one file can consume it', () => {
  const left = Array.from({ length: 40 }, (_, i) => 'value ' + i);
  const g = geometry([
    ['a.py', left.join('\n'), left.map((v, i) => (i % 2 ? 'x' + v : v)).join('\n')],
    ['z.sql', 'SELECT 1', 'SELECT 2'],
    ['gone.rs', 'fn disappeared(){}', null],
  ]);
  assert.equal(g.sites.length, 12);
  assert.equal(g.analyzedFiles, 3);
  assert.equal(g.omittedFiles, 1);
  assert.deepEqual(
    g.sites.slice(0, 3).map((s) => s.file),
    ['a.py', 'z.sql', 'gone.rs'],
  );
  assert.equal(g.sites[2].after, undefined);
});
test('a hot observation group cannot hide an independent recorded action without disclosure', (t) => {
  const { store, write } = memory(t);
  write('price.js', content);
  retain(
    store,
    root(1, 1, 'Busy'),
    ...Array.from({ length: 140 }, (_, i) => point(1, 2 + i, 1)),
    root(2, 1, 'Separate'),
    point(2, 2, 1),
  );
  const r = sourceEvidence(store, [site('price.js', content, 2)]);
  assert.deepEqual(new Set(r.actions.map((a) => a.label)), new Set(['Busy', 'Separate']));
  assert.ok(r.coverage.limitedBy.includes('repeated observations'));
});
test('catalog, handler and local scan match the exact source; handoff has a total byte budget', async (t) => {
  const { store, write } = memory(t);
  write('price.js', content);
  const hash = sha(content),
    source = { file: 'price.js', line: 2, hash };
  retain(store, root(1, 1, 'Reserve'), point(1, 2, 1));
  const project = {
    archive: { store },
    snapshot: { files: new Map([['price.js', { hash }]]) },
    run: {
      api: { routes: [{ methods: ['POST'], path: '/bookings', source }] },
      schema: {
        tables: [{ name: 'booking', id: 'booking', source }],
        edges: [{ from: 'booking', to: 'rooms' }],
      },
    },
    security: {
      report: { phase: 'watching' },
      connections: [
        { ...source, rule: 'example', title: 'Review data access' },
        { ...source, hash: '0'.repeat(64), rule: 'old', title: 'Stale result' },
      ],
    },
  };
  const result = await projectEvidence(project, { sites: [site('price.js', content, 2)] });
  assert.deepEqual(
    result.declarations.map((d) => d.kind),
    ['endpoint', 'relation'],
  );
  assert.deepEqual(result.declarations[1].related, ['rooms']);
  assert.deepEqual(
    result.findings.map((f) => f.title),
    ['Review data access'],
  );
  const mismatched = await projectEvidence(project, { sites: [site('price.js', 'other bytes', 2)] });
  assert.equal(mismatched.declarations, undefined);
  assert.equal(mismatched.findings, undefined);
  const lines = reasoningLines({
    ...result,
    declarations: Array.from({ length: 20 }, () => ({
      ...result.declarations[0],
      label: '🛰️'.repeat(200),
    })),
  }).join('\n');
  assert.match(lines, /Reserve/);
  assert.match(lines, /Verify the result/);
  assert.ok(Buffer.byteLength(lines) <= 3072);
});

test('edit geometry uses the archive line convention and original UTF-16 columns', (t) => {
  const { store, write } = memory(t);
  const before = '\ufefffunction charge(){return 12;} function refund(){return 3;}\n';
  const next = before.replace('12', '18');
  write('buttons.js', before);
  for (const [i, name] of ['charge', 'refund'].entries())
    retain(
      store,
      root(i + 1, 1, name),
      point(i + 1, 2, 1, {
        file: 'buttons.js',
        body: before,
        line: 1,
        column: before.indexOf(name) + 1,
      }),
    );
  const js = sourceEvidence(store, geometry([['buttons.js', before, next]]).sites);
  assert.deepEqual(
    js.checks.map((c) => c.label),
    ['charge'],
  );
  const sql = "SELECT 'a\u2028b';\rSELECT 1;\r",
    edited = sql.replace('SELECT 1', 'SELECT 2');
  write('bookings.sql', sql);
  retain(store, root(3, 1, 'Book'), point(3, 2, 1, { file: 'bookings.sql', body: sql, line: 2 }));
  const changed = geometry([['bookings.sql', sql, edited]]).sites;
  assert.equal(changed[0].before.first, 2);
  assert.equal(sourceEvidence(store, changed).checks[0].label, 'Book');
});
