import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { Store } from '../lib/store.js';
import { query } from '../lib/queries.js';
import { childTiming, increase } from '../lib/timing.js';
import { routeHistory, representative } from '../lib/history.js';
import { memory, sid, tid, workspace } from './fixtures.js';
import { capture, checkout } from './investigation-fixtures.js';

const report = (s, id) => query('investigate_trace', s, { traceId: tid(id) });
function rng(seed = 7) {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
}

test('nanosecond interval union matches an independent occupied-tick oracle with overlaps, clipping and empty intervals', () => {
  const random = rng(),
    base = 1700000000000000000n;
  for (let trial = 0; trial < 150; trial++) {
    const ranges = Array.from({ length: Math.floor(random() * 18) }, () => {
      const a = Math.floor(random() * 47);
      return [a, a + Math.floor(random() * 18)];
    }).sort((a, b) => a[0] - b[0]);
    const cells = new Array(30).fill(0);
    for (const [a, b] of ranges)
      for (let j = Math.max(10, a); j < Math.min(40, b); j++) cells[j - 10]++;
    const time = (s, e, service) => ({
      start: String(base + BigInt(s)),
      end: String(base + BigInt(e)),
      service,
    });
    const result = childTiming(
      time(10, 40, 'A'),
      ranges.map(([a, b], i) => time(a, b, i % 3 ? 'A' : 'B')),
    );
    assert.equal(result.coveredMs, cells.filter((x) => x > 0).length / 1e6);
    assert.equal(result.uncoveredMs, cells.filter((x) => x === 0).length / 1e6);
    assert.equal(result.overlapMs, cells.reduce((n, c) => n + Math.max(0, c - 1), 0) / 1e6);
    assert.equal(result.outsideWindowChildren, ranges.filter(([a, b]) => a < 10 || b > 40).length);
  }
});

test('sparse cohort medoid agrees with brute-force pairwise L1, including implicit zero counts and ties', () => {
  const random = rng(19);
  for (let test = 0; test < 100; test++) {
    const profiles = Array.from({ length: 1 + Math.floor(random() * 20) }, (_, id) => ({
      id,
      routes: new Map(),
    }));
    for (const p of profiles)
      for (let k = 0; k < 15; k++) {
        const n = Math.floor(random() * 7);
        if (n > 2) p.routes.set(k, { count: n });
      }
    const columns = routeHistory(profiles);
    const scores = profiles.map((a) =>
      profiles.reduce(
        (total, b) =>
          total +
          [...columns.keys()].reduce(
            (sum, k) => sum + Math.abs((a.routes.get(k)?.count ?? 0) - (b.routes.get(k)?.count ?? 0)),
            0,
          ),
        0,
      ),
    );
    assert.equal(representative(profiles, columns).id, scores.indexOf(Math.min(...scores)));
  }
});

test('a timing-only regression selects the slowed source and avoids duplicating inherited parent latency', (t) => {
  const { store, write } = memory(t);
  write('prices.js', 'export function tariff() { return 850; }');
  for (let n = 1; n <= 12; n++) capture(store, n, checkout([n === 4 ? 120 : 4], { file: 'prices.js' }));
  capture(store, 13, checkout([80], { file: 'prices.js' }));
  assert.equal(query('compare_traces', store, { before: tid(12), after: tid(13) }).different, false);
  const r = report(store, 13),
    slow = r.findings.filter((x) => x.kind === 'latency_increase');
  assert.equal(r.history.referenceRuns, 12);
  assert.equal(r.history.representativeTraceId, tid(12));
  assert.equal(slow.length, 1);
  assert.equal(slow[0].operation, 'Read tariff');
  assert.equal(slow[0].evidence.observed, 80);
  assert.equal(slow[0].evidence.quantity, 'span-duration-ms');
  assert.equal(slow[0].evidence.anchorObservedMs, 80);
  assert.equal(slow[0].evidence.median, 4);
  assert.equal(slow[0].evidence.samples, 12);
  assert.deepEqual(
    [slow[0].anchor.spanId, slow[0].anchor.source.file, slow[0].anchor.source.line],
    [sid(2), 'prices.js', 1],
  );
  const timing = query('get_source', store, { traceId: tid(13), spanId: sid(1) }).timing;
  assert.equal(timing.coveredMs, 80);
  assert.equal(timing.overlapMs, 2);
  assert.equal(timing.uncoveredMs, 11);
  const local = checkout([4]);
  local[0].end = 102;
  capture(store, 14, local);
  const parent = report(store, 14).findings.find((f) => f.kind === 'latency_increase');
  assert.equal(parent.operation, 'Quote');
  assert.equal(parent.evidence.quantity, 'time-outside-recorded-direct-children-ms');
  assert.equal(parent.evidence.anchorObservedMs, 98);
});

test('distinguishes repeated calls from a slow individual call and ordinary jitter', (t) => {
  const { store } = memory(t);
  for (let i = 1; i <= 12; i++) capture(store, i, checkout([3, 3.1, 3.2, 3.3]));
  capture(store, 13, checkout([3.05, 3.12, 3.23, 3.42]));
  assert.deepEqual(report(store, 13).findings, []);
  capture(store, 14, checkout(new Array(16).fill(3)));
  const burst = report(store, 14).findings;
  assert.deepEqual(
    burst.map((f) => f.kind),
    ['call_count_increase'],
  );
  assert.equal(burst[0].evidence.median, 4);
  capture(store, 15, checkout([3, 3.1, 58, 3.2]));
  const tail = report(store, 15).findings.find((f) => f.kind === 'latency_increase');
  assert.equal(tail.evidence.metric, 'maximum');
  assert.equal(tail.evidence.observed, 58);
  assert.equal(tail.anchor.spanId, sid(4));
  assert.equal(tail.evidence.samples, 13);
});

test('a known slow regime is not flagged just because it is far from a population median', () => {
  const mixed = [4, 4, 4, 4, 4, 4, 4, 4, 4, 80, 80, 80];
  assert.equal(increase(82, mixed, 2, 0.25), null);
  assert.equal(increase(115, mixed, 2, 0.25).p90, 80);
  assert.equal(increase(12, [1, 1, 1, 1, 1, 1, 1, 1, 1, 10, 10, 10], 2, 0.5), null);
});
test('prioritizes a newly failing leaf over a repeatedly observed handled error and labels both', (t) => {
  const { store } = memory(t);
  function run(bad) {
    return [
      { id: 1, name: 'Submit', start: 0, end: 40, error: bad },
      { id: 2, parent: 1, name: 'Best effort signal', start: 1, end: 2, error: true },
      { id: 3, parent: 1, name: 'Write receipt', start: 3, end: 13, error: bad, layer: 'database' },
    ];
  }
  for (let i = 1; i <= 10; i++) capture(store, i, run(false));
  capture(store, 11, run(true));
  const errors = report(store, 11).findings.filter((f) => f.kind === 'terminal_error');
  assert.deepEqual(
    errors.map((f) => f.operation),
    ['Write receipt', 'Best effort signal'],
  );
  assert.deepEqual(
    errors.map((f) => f.evidence.priorTerminalErrorRuns),
    [0, 10],
  );
  assert.equal(errors[0].evidence.errorAncestors, 1);
});

test('changed branches report their frontier, with removed operations linked to a real historical span', (t) => {
  const { store } = memory(t);
  function branch(name) {
    return [
      { id: 1, name: 'Root', start: 0, end: 12 },
      { id: 2, parent: 1, name, start: 1, end: 8 },
      { id: 3, parent: 2, name: 'Nested', start: 2, end: 5 },
    ];
  }
  for (let i = 1; i <= 8; i++) capture(store, i, branch('Original'));
  capture(store, 9, branch('Replacement'));
  const r = report(store, 9);
  assert.deepEqual(
    r.findings.map((f) => [f.kind, f.operation]),
    [
      ['unseen_path', 'Replacement'],
      ['absent_path', 'Original'],
    ],
  );
  assert.equal(r.findings[0].anchor.traceId, tid(9));
  assert.equal(r.findings[1].anchor.traceId, r.history.representativeTraceId);
  assert.equal(
    query('get_trace', store, { traceId: r.findings[1].anchor.traceId }).spans.find(
      (s) => s.spanId === r.findings[1].anchor.spanId,
    ).name,
    'Original',
  );
});

test('abstains on thin or incomplete history and excludes different features, different roots, overlapping and future runs', (t) => {
  const { store } = memory(t);
  for (let i = 1; i <= 6; i++) capture(store, i, checkout([4]));
  capture(store, 7, checkout([4], { rootName: 'Other entry' }));
  const orphan = checkout([4]);
  orphan.push({ id: 7, parent: 77, name: 'Missing parent', start: 1, end: 2 });
  capture(store, 8, orphan);
  const other = checkout([4]);
  other[1].feature = 'embedded';
  capture(store, 9, other);
  capture(store, 10, checkout([20000]));
  capture(store, 11, checkout([80]));
  capture(store, 12, checkout([4]));
  const r = report(store, 11);
  assert.equal(r.history.state, 'limited');
  assert.deepEqual(r.history.traceIds, [6, 5, 4, 3, 2, 1].map(tid));
  assert.deepEqual(r.history.excluded, { overlapping: 1, scope: 2, incomplete: 1, atCapacity: 0 });
  assert.deepEqual(r.findings, []);
  assert.equal(report(store, 8).history.stop, 'incomplete-target');
  capture(store, 13, checkout([4]), { feature: null });
  assert.equal(report(store, 13).history.stop, 'unnamed-target');
});

test('capacity-saturated captures are excluded from history and cannot assert missing work', (t) => {
  const { store } = memory(t, { maxSpans: 4 });
  for (let i = 1; i <= 8; i++) capture(store, i, checkout([4]));
  capture(store, 9, checkout([4, 4, 4], { fail: true }));
  const saturated = report(store, 9);
  assert.equal(saturated.coverage.atConfiguredSpanLimit, true);
  assert.equal(saturated.history.stop, 'span-cap-target');
  assert.ok(saturated.findings.every((f) => f.kind === 'terminal_error'));
  capture(store, 10, checkout([4]));
  assert.equal(report(store, 10).history.excluded.atCapacity, 1);
});

test('skewed and cross-service child clocks never manufacture a parent timing alarm', (t) => {
  const { store } = memory(t);
  for (let i = 1; i <= 9; i++) capture(store, i, checkout([4]));
  const spans = checkout([4]);
  spans[0].end = 140;
  spans[1].service = 'database-host';
  spans[1].start = 149;
  spans[1].end = 153;
  capture(store, 10, spans);
  const r = report(store, 10),
    root = query('get_source', store, { traceId: tid(10), spanId: sid(1) }).timing;
  assert.equal(root.comparable, false);
  assert.equal(root.outsideWindowChildren, 1);
  assert.equal(root.crossServiceChildren, 1);
  assert.ok(!r.findings.some((f) => f.kind === 'latency_increase' && f.operation === 'Quote'));
  assert.ok(!r.timing.leaders.some((s) => s.spanId === sid(1)));
});

test('history cache revalidates late repairs, duplicate updates and writes from a second archive connection', (t) => {
  const { root } = workspace(t),
    db = path.join(root, 'history.sqlite');
  const primary = new Store({ root, db }),
    other = new Store({ root, db });
  try {
    for (let i = 1; i <= 6; i++) capture(primary, i, checkout([4]));
    capture(primary, 7, [
      { id: 3, parent: 7, name: 'Detail', start: 3, end: 4 },
      { id: 1, name: 'Quote', start: 0, end: 9 },
    ]);
    capture(primary, 8, checkout([80]));
    assert.equal(report(primary, 8).history.referenceRuns, 6);
    capture(other, 7, [{ id: 7, parent: 1, name: 'Repair', start: 2, end: 5 }]);
    assert.equal(report(primary, 8).history.referenceRuns, 7);
    capture(primary, 7, [{ id: 9, parent: 33, name: 'Late fragment', start: 1, end: 2 }]);
    assert.equal(report(primary, 8).history.referenceRuns, 6);
  } finally {
    primary.close();
    other.close();
  }
});

test('the historical span-work ceiling and finding limit are explicit in the result', (t) => {
  const { store } = memory(t);
  const many = Array.from({ length: 1700 }, (_, i) => ({
    id: i + 1,
    parent: i ? 1 : null,
    name: i ? 'Op ' + i : 'Quote',
    start: 1,
    end: 6,
  }));
  for (let i = 1; i <= 20; i++) capture(store, i, many);
  capture(store, 21, [
    { id: 1, name: 'Quote', start: 0, end: 10 },
    ...Array.from({ length: 22 }, (_, i) => ({
      id: i + 2,
      parent: 1,
      name: 'Failure ' + i,
      start: 1,
      end: 5,
      error: true,
    })),
  ]);
  const r = report(store, 21);
  assert.equal(r.history.stop, 'span-limit');
  assert.equal(r.history.referenceRuns, 19);
  assert.ok(r.history.examinedSpans <= 32768);
  assert.equal(r.findings.length, 12);
  assert.ok(r.omittedFindings > 0);
  assert.ok(r.findings.every((f) => f.kind === 'terminal_error'));
});
test('caps historical work and distinguishes equal-cost runs from a typical observed representative', (t) => {
  const { store } = memory(t);
  for (let i = 1; i <= 100; i++) capture(store, i, checkout([4]));
  capture(store, 101, checkout([80]));
  let r = report(store, 101);
  assert.equal(r.history.referenceRuns, 24);
  assert.equal(r.history.stop, 'cohort-limit');
  for (let i = 102; i <= 199; i++) capture(store, i, checkout([4], { rootName: 'Different route' }));
  capture(store, 200, checkout([80]));
  r = report(store, 200);
  assert.equal(r.history.referenceRuns, 0);
  assert.equal(r.history.examined, 96);
  assert.equal(r.history.stop, 'scan-limit');
});
