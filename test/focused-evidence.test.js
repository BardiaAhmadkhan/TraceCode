import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from '../lib/store.js';
import { trace } from '../lib/analysis.js';
import { query } from '../lib/queries.js';
import { memory, workspace, tid, sid } from './fixtures.js';
import { capture } from './investigation-fixtures.js';

test('focused context preserves actual ancestry, excludes siblings, and rechecks the file even on repeated queries', (t) => {
  const { store, write } = memory(t);
  write('rate.js', 'export function calculate() {\n  return 42;\n}\n');
  const nodes = [
    { id: 1, name: 'Root', start: 0, end: 100 },
    { id: 2, parent: 1, name: 'Save', start: 2, end: 90 },
    { id: 3, parent: 2, name: 'Rate', start: 3, end: 70, file: 'rate.js', line: 2 },
    { id: 4, parent: 3, name: 'Read', start: 4, end: 10 },
    { id: 5, parent: 3, name: 'Failed child', start: 12, end: 20, error: true },
    { id: 6, parent: 1, name: 'Unrelated branch', start: 20, end: 35 },
    { id: 7, parent: 6, name: 'Unrelated error', start: 22, end: 26, error: true },
  ];
  capture(store, 1, nodes);
  const args = { traceId: tid(1), spanId: sid(3) };
  for (const maxChars of [1200, 1400, 2800, 48000]) {
    const packet = query('get_context', store, { ...args, maxChars });
    assert.ok(JSON.stringify(packet).length <= maxChars);
    assert.equal(packet.spans[0].id, sid(3));
    assert.deepEqual(
      packet.spans.slice(0, 3).map((s) => s.id),
      [3, 2, 1].map(sid),
    );
    assert.ok(packet.spans.every((s) => [1, 2, 3, 4, 5].map(sid).includes(s.id)));
    assert.equal(packet.focus.eligibleSpans, 5);
    assert.equal(packet.spanCount, packet.omittedSpans + packet.spans.length);
  }
  assert.ok(query('get_context', store, args).spans[0].excerpt.lines.includes('  return 42;'));
  write('rate.js', 'export function calculate() { return 101; }');
  assert.equal(query('get_context', store, args).spans[0].excerpt.state, 'changed-since-capture');
  assert.throws(() => query('get_context', store, { ...args, spanId: sid(99) }), /Span not found/);
});

test('long escaped labels, a deep chain and a cycle cannot displace the focus or exceed its budget', (t) => {
  const { store } = memory(t);
  const nodes = Array.from({ length: 170 }, (_, i) => ({
    id: i + 1,
    parent: i || null,
    name: i === 169 ? '\u0001'.repeat(198) + 'x' : 'Ancestor ' + i,
    start: i,
    end: 400 - i,
  }));
  capture(store, 1, nodes, { feature: '\u0002'.repeat(198) + 'x' });
  for (const maxChars of [1200, 1201, 1753, 3999, 48000]) {
    const p = query('get_context', store, { traceId: tid(1), spanId: sid(170), maxChars });
    assert.ok(JSON.stringify(p).length <= maxChars);
    assert.equal(p.spans[0].id, sid(170));
    assert.equal(p.focus.observedAncestors, 169);
    assert.equal(p.spans.length, new Set(p.spans.map((s) => s.id)).size);
  }
  capture(store, 2, [
    { id: 1, parent: 2, name: 'A', start: 0, end: 20 },
    { id: 2, parent: 1, name: 'B', start: 2, end: 8 },
  ]);
  const cycle = query('get_context', store, { traceId: tid(2), spanId: sid(2), maxChars: 1200 });
  assert.equal(cycle.focus.lineage, 'cycle');
  assert.equal(cycle.focus.eligibleSpans, 2);
  assert.equal(cycle.spans.length, 2);
});

test('whole-trace context never reads source for spans that cannot fit the requested packet', (t) => {
  const { store, write } = memory(t);
  const nodes = [];
  for (let i = 1; i <= 50; i++) {
    const file = 'op' + i + '.js';
    write(file, 'export function op() { return 1; }');
    nodes.push({
      id: i,
      parent: i === 1 ? null : 1,
      name: 'Operation ' + i,
      file,
      start: i,
      end: 200 - i,
    });
  }
  capture(store, 1, nodes);
  const calls = [],
    original = store.sources.excerpt.bind(store.sources);
  store.sources.excerpt = (ref, ...rest) => {
    calls.push(ref.file);
    return original(ref, ...rest);
  };
  const packet = query('get_context', store, { traceId: tid(1), maxChars: 1200 });
  const files = new Set(packet.spans.map((s) => s.source?.file));
  assert.ok(calls.length > 0 && calls.length < 10);
  assert.ok(calls.every((f) => files.has(f)));
  assert.ok(JSON.stringify(packet).length <= 1200);
});

test('indexed impact agrees with a full ancestry traversal on dense and sparse hits, missing parents, cycles and nested features', (t) => {
  const { store, write } = memory(t);
  write('point.js', 'export function match() { return 1; }');
  write('other.js', 'export function other() { return 2; }');
  for (let k = 1; k <= 21; k++) {
    const nodes = Array.from({ length: 70 }, (_, i) => ({
      id: i + 1,
      parent: i
        ? i === 5 && k % 3 === 0
          ? 88
          : i === 6 && k % 4 === 0
            ? 8
            : i === 7 && k % 4 === 0
              ? 7
              : k % 2
                ? i
                : Math.ceil(i / 2)
        : null,
      name: 'Node ' + i,
      feature: i === 8 ? 'nested' : undefined,
      start: i,
      end: 200 - i,
      file: (k % 3 === 0 ? i === 69 : i % 4 !== 0) ? 'point.js' : 'other.js',
    }));
    capture(store, k, nodes, { feature: k % 5 === 0 ? null : 'feature.' + (k % 3) });
  }
  const expected = new Map();
  let missing = 0;
  for (let i = 1; i <= 21; i++)
    for (const s of trace(store, tid(i)).spans) {
      if (s.source?.file !== 'point.js' || s.source.symbol !== 'match') continue;
      if (!s.featureContext || s.lineage === 'cycle') {
        missing++;
        continue;
      }
      const row = expected.get(s.featureContext) ?? { spans: 0, ids: new Set() };
      row.spans++;
      row.ids.add(tid(i));
      expected.set(s.featureContext, row);
    }
  const r = query('find_impact', store, { file: 'point.js', symbol: 'match' });
  assert.equal(r.unattributedSpans, missing);
  assert.equal(r.features.length, expected.size);
  for (const f of r.features) {
    const e = expected.get(f.feature);
    assert.equal(f.spans, e.spans);
    assert.equal(f.traces, e.ids.size);
    assert.equal(f.exampleTraceId, [...e.ids].sort()[0]);
  }
  r.features.length = 0;
  assert.equal(
    query('find_impact', store, { file: 'point.js', symbol: 'match' }).features.length,
    expected.size,
  );
});

test('cached impact reflects late parents, independent writers and retention-only eviction', (t) => {
  const { root, write } = workspace(t),
    db = path.join(root, 'impact.sqlite');
  write('rate.js', 'export function rate(){}');
  const a = new Store({ root, db }),
    b = new Store({ root, db, maxTraces: 1 });
  try {
    capture(a, 1, [{ id: 2, parent: 1, name: 'Rate', start: 1, end: 2, file: 'rate.js' }]);
    const read = () => query('find_impact', a, { file: 'rate.js' });
    assert.equal(read().unattributedSpans, 1);
    assert.equal(read().features.length, 0);
    capture(b, 1, [{ id: 1, name: 'Quote', start: 0, end: 3 }]);
    assert.equal(read().features[0].spans, 1);
    capture(a, 2, [{ id: 1, name: 'Another', start: 0, end: 2 }]);
    assert.equal(read().features.length, 1);
    b.ingest({});
    assert.equal(read().features.length, 0);
  } finally {
    a.close();
    b.close();
  }
});
