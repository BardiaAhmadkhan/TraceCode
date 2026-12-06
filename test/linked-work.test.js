import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { LinkedWork } from '../lib/linked-work.js';
import { decodeExport } from '../lib/otlp.js';
import { query } from '../lib/queries.js';
import { Store } from '../lib/store.js';
import { backgroundSummary } from '../lib/coding/background-summary.js';
import { selectionSeeds } from '../lib/coding/selection.js';
import { memory, workspace, field, pack, sid, span, tid } from './fixtures.js';

const addr = (trace, id = 1) => ({ traceId: tid(trace), spanId: sid(id) });
const op = (trace, id, kind, extra = {}) => span(id, { ...addr(trace, id), kind, ...extra });
const work = (store, trace = 1, id = 1) => query('get_linked_execution', store, addr(trace, id));
const retain = (store, ...spans) => assert.deepEqual(store.ingest(pack(spans)), {});

test('shared consumers inside the selected trace stay out of both action and focused-publisher source', (t) => {
  const { store, write } = memory(t);
  write('batch.sql', '-- another message');
  const hash = createHash('sha256').update('-- another message').digest('hex');
  const source = [
    field('code.file.path', 'batch.sql'),
    field('code.line.number', 1),
    field('tracecode.source.sha256', hash),
  ];
  retain(
    store,
    op(1, 1, 1, { attributes: [field('tracecode.layer', 'ui')] }),
    op(1, 2, 4, { parentSpanId: sid(1) }),
    op(1, 3, 5, { parentSpanId: sid(2), links: [addr(1, 2), addr(99)] }),
    op(1, 4, 1, { parentSpanId: sid(3), status: { code: 2 }, attributes: source }),
    op(1, 5, 5, { parentSpanId: sid(2) }),
    op(1, 6, 1, { parentSpanId: sid(5) }),
    op(1, 7, 5, { parentSpanId: sid(1), links: [addr(97)] }),
    op(1, 8, 1, { parentSpanId: sid(7), status: { code: 2 }, attributes: source }),
  );
  const p = { snapshot: { files: new Map([['batch.sql', { hash }]]) }, archive: { store } };
  const basis = (spanId) =>
    selectionSeeds(p, { kind: 'interaction', traceId: tid(1), spanId }, () => {});
  const click = basis();
  assert.equal(click.recording.errors, 0);
  assert.equal(click.recording.operations, 4);
  assert.equal(click.recording.background.workers[0].scope, 'boundary');
  assert.equal(click.recording.background.workers[1].scope, 'already-in-action');
  assert.deepEqual(
    work(store, 1, 2).edges.map((e) => e.relation),
    ['parent-and-link', 'parent'],
  );
  assert.ok(!click.seeds.some((s) => s.file === 'batch.sql'));
  assert.ok(!basis(sid(2)).seeds.some((s) => s.file === 'batch.sql'));
  assert.equal(basis(sid(4)).seeds[0].file, 'batch.sql');
});

test('the assistant summary prioritizes worker failures, shares duplicate observations and bounds UTF-8 cost', () => {
  const worker = (i) => ({
    consumer: { ...addr(i + 1), name: 'Process ' + i, service: 'mail' },
    inputs: [{ producer: { ...addr(81), name: 'Send receipt' } }],
    scope: 'linked',
    operations: 2,
    errors: i === 23 ? 1 : 0,
    failureSites:
      i === 23
        ? [{ operation: 'Charge failed', file: '台帳.sql', line: 2, relation: 'reported source' }]
        : [],
  });
  const r = {
    steps: [
      {
        label: 'Submit',
        traceId: tid(81),
        background: {
          workers: Array.from({ length: 24 }, (_, i) => worker(i)),
          withoutConsumer: 0,
          limitedBy: [],
        },
      },
    ],
  };
  const text = backgroundSummary([r, r]).join('\n');
  assert.match(text, /^Background worker · mail \/ Process 23/);
  assert.equal(text.match(/Charge failed/g).length, 1);
  assert.match(text, /more worker summaries/);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 3072);
});

test('typed links scope worker children across traces and ambient parents, then follow later publishers', (t) => {
  const { store } = memory(t);
  retain(
    store,
    op(4, 1, 5, { links: [addr(2, 3)] }),
    op(1, 1, 4),
    op(2, 1, 5, { parentSpanId: sid(6), links: [addr(1)] }),
    op(2, 2, 1, { parentSpanId: sid(1), status: { code: 2 } }),
    op(2, 3, 4, { parentSpanId: sid(1) }),
    op(2, 6, 2),
    op(2, 7, 1, { parentSpanId: sid(6), status: { code: 2 } }),
    op(2, 8, 5, { parentSpanId: sid(1), links: [addr(9)] }),
    op(2, 9, 1, { parentSpanId: sid(8), status: { code: 2 } }),
    op(7, 1, 1, { links: [addr(1)] }),
    op(7, 2, 5, { name: 'op-1' }),
  );
  const result = work(store);
  assert.deepEqual(
    result.edges.map((e) => e.hop),
    [1, 2],
  );
  assert.deepEqual(
    result.workers.map((w) => w.consumer.traceId),
    [tid(2), tid(4)],
  );
  assert.deepEqual(
    result.workers[0].operations.map((s) => s.spanId),
    [sid(1), sid(2), sid(3)],
  );
  assert.equal(result.workers[0].operations[0].parentId, sid(6));
  assert.equal(result.workers[0].separateConsumers, 1);
  assert.equal(result.otherReferences, 1);
  assert.deepEqual(result.limitedBy, []);
  assert.throws(() => work(store, 7, 1), /producer span/);
  assert.throws(() => work(store, 55), /not found/);
});

test('fan-in, incomplete telemetry, declared batches and malformed ancestry stop at the worker boundary', (t) => {
  const { store } = memory(t);
  retain(
    store,
    op(1, 1, 4),
    op(2, 1, 5, { links: [addr(1), addr(99)] }),
    op(3, 1, 5, { links: [addr(1)], droppedLinksCount: 3 }),
    op(4, 1, 5, { links: [addr(1)], attributes: [field('messaging.batch.message_count', 12)] }),
    op(5, 1, 5, { links: [addr(1), { traceId: 'bad' }] }),
    op(6, 1, 5, { links: [addr(1), ...Array.from({ length: 129 }, (_, i) => addr(10 + i))] }),
    op(7, 1, 4, { attributes: [field('messaging.batch.message_count', 2)] }),
    op(8, 1, 5, { links: [addr(7)] }),
    op(9, 1, 5, { links: [addr(9, 2)] }),
    op(9, 2, 4, { parentSpanId: sid(1) }),
  );
  const bound = work(store);
  assert.equal(bound.workers.length, 5);
  assert.ok(bound.workers.every((w) => w.scope === 'boundary' && !w.operations.length));
  assert.ok(bound.workers[0].reasons.includes('multiple recorded links'));
  assert.equal(bound.workers[1].linkLoss.upstream, 3);
  assert.equal(bound.workers[2].reasons[0], 'consumer reported 12 messages');
  assert.equal(bound.workers[3].linkLoss.invalid, 1);
  assert.equal(bound.workers[4].linkLoss.capped, 2);
  assert.deepEqual(work(store, 7).workers[0].reasons, ['producer reported 2 messages']);
  assert.deepEqual(work(store, 9, 2).workers[0].reasons, ['cyclic parent and publish evidence']);
});

test('frontiers report real limits, preserve distinct deliveries, and terminate on reconverging graphs', (t) => {
  const { store } = memory(t);
  retain(store, op(1, 1, 4));
  for (let i = 2; i <= 5; i++)
    retain(
      store,
      op(i, 1, 5, { links: [addr(i - 1, i === 2 ? 1 : 2)] }),
      op(i, 2, 4, { parentSpanId: sid(1) }),
    );
  assert.deepEqual(
    work(store).edges.map((e) => e.hop),
    [1, 2, 3],
  );
  assert.deepEqual(work(store).limitedBy, ['hops']);
  retain(store, op(6, 1, 4), op(6, 2, 5, { links: [addr(6), addr(2, 2)] }));
  assert.ok(work(store, 6).workers[0].reasons.includes('multiple recorded links'));
  retain(
    store,
    op(12, 1, 4),
    op(13, 1, 5, { links: [addr(12)] }),
    ...Array.from({ length: 450 }, (_, i) => op(13, i + 2, 1, { parentSpanId: sid(1) })),
  );
  const wide = work(store, 12);
  assert.equal(wide.workers[0].operations.length, 384);
  assert.equal(wide.workers[0].partial, true);
  assert.ok(wide.limitedBy.includes('operations'));
  retain(
    store,
    op(15, 1, 4),
    ...Array.from({ length: 220 }, (_, i) => op(100 + i, 1, 5, { links: [addr(15)] })),
  );
  const many = work(store, 15);
  assert.equal(many.workers.length, 24);
  assert.ok(many.limitedBy.includes('workers') && many.limitedBy.includes('references'));
  assert.deepEqual(many, work(store, 15));
  const session = new LinkedWork(store);
  session.fromProducer(addr(15));
  const exhausted = session.fromProducer(addr(1));
  assert.ok(exhausted.limitedBy.includes('references'));
  assert.equal(exhausted.withoutConsumer, 0);
});

test('a cross-trace feedback loop retains both edges and expands each worker once', (t) => {
  const { store } = memory(t);
  retain(
    store,
    op(1, 1, 5, { links: [addr(2, 2)] }),
    op(1, 2, 4, { parentSpanId: sid(1) }),
    op(2, 1, 5, { links: [addr(1, 2)] }),
    op(2, 2, 4, { parentSpanId: sid(1) }),
  );
  const graph = work(store, 1, 2);
  assert.deepEqual(
    graph.edges.map((e) => e.hop),
    [1, 2],
  );
  assert.equal(graph.workers.length, 2);
  assert.equal(graph.producersExamined, 2);
  assert.deepEqual(graph.limitedBy, []);
});

test('late exports appear and evicted worker traces disappear without stale joins', (t) => {
  const { store } = memory(t, { maxTraces: 2 });
  retain(store, op(2, 1, 5, { links: [addr(1)] }), op(1, 1, 4));
  assert.equal(work(store).workers.length, 1);
  retain(store, op(3, 1, 1));
  assert.equal(work(store).withoutConsumer, 1);
  retain(store, op(2, 1, 5, { links: [addr(1)] }));
  assert.throws(() => work(store), /not found/);
});

test('faithful pre-batch replays enrich metadata in place and conflicting counts cannot replace it', (t) => {
  const { root } = workspace(t),
    db = path.join(root, 'prior.sqlite');
  const s = new Store({ root, db });
  const producer = op(1, 1, 4);
  const old = op(2, 1, 5, { links: [addr(1)] });
  const batch = { ...old, attributes: [field('messaging.batch.message_count', 3)] };
  try {
    retain(s, producer, old);
    const previous = decodeExport(pack([old])).records[0];
    s.sql
      .prepare('UPDATE spans SET capture=2,digest=? WHERE trace=? AND id=?')
      .run(createHash('sha256').update(JSON.stringify(previous)).digest('hex'), tid(2), sid(1));
    const age = s.sql.prepare('SELECT touched FROM traces WHERE id=?').get(tid(2)).touched;
    assert.deepEqual(work(s).workers[0].reasons, ['batch metadata predates this recorder']);
    assert.equal(s.ingest(pack([{ ...batch, name: 'different' }])).partialSuccess.rejectedSpans, '1');
    retain(s, batch, batch);
    assert.equal(s.sql.prepare('SELECT touched FROM traces WHERE id=?').get(tid(2)).touched, age);
    assert.equal(s.ingest(pack([old])).partialSuccess.rejectedSpans, '1');
    assert.deepEqual(work(s).workers[0].reasons, ['consumer reported 3 messages']);
  } finally {
    s.close();
  }
  const reader = new Store({ root, db, readOnly: true });
  try {
    assert.equal(work(reader).workers[0].recordedLinks, 1);
    assert.equal(reader.sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const plan = reader.sql
      .prepare(
        'EXPLAIN QUERY PLAN SELECT record FROM spans WHERE trace=? AND parent=? ORDER BY id LIMIT 5',
      )
      .all(tid(2), sid(1));
    assert.ok(plan.some((row) => row.detail.includes('spans_children')));
  } finally {
    reader.close();
  }
});
