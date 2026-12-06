import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from '../lib/store.js';
import { query } from '../lib/queries.js';
import { field, memory, pack, sid, span, tid, workspace } from './fixtures.js';

test('accepts independent arrival order, nanoseconds and identical retries, and reports conflicting reuse', (t) => {
  const { store } = memory(t);
  const child = span(2, { parentSpanId: sid(1) }),
    root = span(1, { attributes: [field('tracecode.feature', 'quote')] });
  assert.deepEqual(store.ingest(pack([child])), {});
  assert.deepEqual(query('get_trace', store, { traceId: tid(1) }).gaps.missingParents, [sid(1)]);
  assert.deepEqual(store.ingest(pack([root, child])), {});
  assert.equal(
    store.ingest(pack([{ ...root, name: 'changed' }, span(3, { traceId: tid(0) })])).partialSuccess
      .rejectedSpans,
    '2',
  );
  const result = query('get_trace', store, { traceId: tid(1) });
  assert.deepEqual(result.gaps, { missingParents: [], cycleMembers: [] });
  assert.equal(result.spans[1].featureContext, 'quote');
  assert.equal(result.spans[1].depth, 1);
  assert.equal(BigInt(result.spans[0].start), 1700000000000000001n);
  assert.equal(result.spans[0].name, 'op-1');
  assert.equal(store.list().traces[0].spanCount, 2);
  assert.equal(store.features()[0].traces, 1);
});

test('commits whole batches and persists only retained telemetry across reopening', (t) => {
  const { root } = workspace(t),
    db = path.join(root, 'archive.sqlite');
  let s = new Store({ root, db });
  try {
    const receipt = pack([
      span(1, {
        attributes: [
          field('db.query.text', 'secret-literal'),
          field('http.request.header.cookie', 'secret-cookie'),
        ],
      }),
    ]);
    assert.throws(() =>
      s.ingest({ resourceSpans: [...receipt.resourceSpans, { scopeSpans: 'invalid' }] }),
    );
    assert.equal(s.list().traces.length, 0);
    s.ingest(receipt);
    assert.doesNotMatch(JSON.stringify(s.records(tid(1))), /secret-/);
  } finally {
    s.close();
  }
  s = new Store({ root, db });
  try {
    assert.equal(s.list().traces[0].traceId, tid(1));
  } finally {
    s.close();
  }
  const other = workspace(t);
  assert.throws(() => new Store({ root: other.root, db }), /another source root/);
});

test('enforces limits, evicts whole traces and paginates in stable order', (t) => {
  const { store } = memory(t, { maxTraces: 2, maxSpans: 2 });
  assert.equal(store.ingest(pack([span(1), span(2), span(3)])).partialSuccess.rejectedSpans, '1');
  store.ingest(pack([span(1, { traceId: tid(2) }), span(1, { traceId: tid(3) })]));
  assert.equal(store.list({ limit: 1 }).nextOffset, 1);
  assert.equal(store.list({ limit: 1, offset: 1 }).nextOffset, null);
  assert.throws(() => store.records(tid(1)), /not found/);
  assert.equal(store.sql.prepare('SELECT count(*) AS n FROM spans').get().n, 2);
});

test('generic OpenTelemetry spans use database semantic conventions and skip unrelated fields', (t) => {
  const { store } = memory(t);
  const raw = span(10, {
    traceId: tid(15).toUpperCase(),
    spanId: sid(10).toUpperCase(),
    kind: 3,
    attributes: [field('db.system.name', 'sqlite'), field('db.operation.name', 'SELECT')],
    futureField: 123,
  });
  store.ingest(pack([raw]));
  const [r] = store.records(tid(15));
  assert.equal(r.layer, 'database');
  assert.equal(r.operation, 'SELECT');
  assert.equal(r.source, null);
  assert.equal(r.futureField, undefined);
  assert.deepEqual(store.features(), []);
});

test('batch trace counters preserve accepted arrival order, capacity and the earliest timestamp', (t) => {
  const { store } = memory(t, { maxTraces: 2, maxSpans: 2 });
  const early = span(2, { startTimeUnixNano: '1' });
  const b = span(1, { traceId: tid(2) });
  const receipt = store.ingest(pack([span(1), b, early, early, { ...b, name: 'conflict' }, span(3)]));
  assert.equal(receipt.partialSuccess.rejectedSpans, '2');
  const rows = store.sql.prepare('SELECT id,count,started,touched FROM traces ORDER BY id').all();
  assert.deepEqual(
    rows.map((r) => [r.count, r.touched]),
    [
      [2, 3],
      [1, 2],
    ],
  );
  assert.equal(rows[0].started, '1'.padStart(20, '0'));
  store.ingest(pack([span(1, { traceId: tid(3) }), b]));
  assert.deepEqual(
    store
      .list()
      .traces.map((r) => r.traceId)
      .sort(),
    [tid(1), tid(3)],
  );
});

test('impact follows only the nearest feature ancestor and counts orphan evidence separately', (t) => {
  const { store, write } = memory(t);
  write('logic.ts', 'export function cost() { return 10; }');
  const at = [field('code.file.path', 'logic.ts'), field('code.line.number', 1)];
  store.ingest(
    pack([
      span(1),
      span(2, { parentSpanId: sid(1), attributes: [field('tracecode.feature', 'buy')] }),
      span(3, { parentSpanId: sid(1), attributes: [field('tracecode.feature', 'sell')] }),
      span(4, { parentSpanId: sid(2), attributes: at }),
      span(5, { parentSpanId: sid(77), attributes: at }),
    ]),
  );
  const result = query('find_impact', store, { file: 'logic.ts', symbol: 'cost' });
  assert.deepEqual(
    result.features.map((f) => f.feature),
    ['buy'],
  );
  assert.equal(result.unattributedSpans, 1);
  assert.equal(query('get_graph', store, {}).edges[0].calls, 3);
  assert.equal(query('list_traces', store, { feature: 'sell' }).traces.length, 1);
});

test('cyclic evidence remains inspectable and incomplete paths cannot become definitive diffs', (t) => {
  const { store } = memory(t);
  store.ingest(
    pack([
      span(1, { parentSpanId: sid(2) }),
      span(2, { parentSpanId: sid(1) }),
      span(3, { parentSpanId: sid(2) }),
    ]),
  );
  const sample = query('get_trace', store, { traceId: tid(1) });
  assert.deepEqual(sample.gaps.cycleMembers, [sid(1), sid(2)]);
  assert.ok(sample.spans.every((s) => s.lineage === 'cycle'));
  assert.ok(
    query('compare_traces', store, { before: tid(1), after: tid(1) }).warnings.some((v) =>
      v.includes('incomplete'),
    ),
  );
});

test('compares call multiplicity, status and parent identity without depending on timing or span IDs', (t) => {
  const { store } = memory(t);
  const run = (trace, base, repeat, error) => [
    span(base, {
      traceId: tid(trace),
      name: 'quote',
      attributes: [field('tracecode.feature', 'quote')],
    }),
    ...Array.from({ length: repeat }, (_, i) =>
      span(base + 1 + i, {
        traceId: tid(trace),
        name: 'read',
        parentSpanId: sid(base),
        status: { code: error ? 2 : 1 },
      }),
    ),
  ];
  store.ingest(pack([...run(1, 1, 1, false), ...run(2, 11, 1, false), ...run(3, 21, 2, true)]));
  assert.equal(query('compare_traces', store, { before: tid(1), after: tid(2) }).different, false);
  const diff = query('compare_traces', store, { before: tid(1), after: tid(3) });
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0].beforeCount, 1);
  assert.equal(diff.changed[0].errors, 2);
  assert.deepEqual(diff.versions.after, [{ service: 'app', version: 'test' }]);
  const graph = query('get_graph', store, { traceId: tid(3) });
  assert.equal(graph.edges[0].calls, 2);
  assert.match(graph.mermaid, /flowchart LR/);
});
