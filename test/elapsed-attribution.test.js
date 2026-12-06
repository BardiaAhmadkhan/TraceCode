import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { analyzeSpans } from '../lib/analysis.js';
import { elapsedExposure } from '../lib/elapsed-exposure.js';
import { childTiming } from '../lib/timing.js';
import { replay, scheduleLayout } from '../lib/schedule-replay.js';
import { decodeExport } from '../lib/otlp.js';
import { query } from '../lib/queries.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { field, span, tid, sid, pack, memory } from './fixtures.js';

let sequence = 11517;
const random = (n) => {
  sequence = (Math.imul(1664525, sequence) + 1013904223) >>> 0;
  return sequence % n;
};
const epoch = 1700000000000000000n;
const stamp = (n) => (epoch + BigInt(n)).toString().padStart(20, '0');
function layout(points) {
  const root = { clockId: 'clock', spanId: 'p', service: 'app', start: stamp(0), end: stamp(100) };
  const children = points
    .map(([start, length, key], i) => ({
      start: stamp(start),
      end: stamp(start + length),
      route: key,
      id: i,
      spanId: String(i),
      service: 'app',
      clockId: 'clock',
    }))
    .sort((a, b) => a.start.localeCompare(b.start));
  return scheduleLayout(root, children, childTiming(root, children));
}
test('swept exposure agrees with an independent per-tick active-branch oracle, including ties, nesting and zero-width calls', () => {
  for (let trial = 0; trial < 110; trial++) {
    const nodes = [{ id: 0, parent: null, a: 0, b: 36 }];
    for (let id = 1; id < 28; id++) {
      const parent = random(id),
        p = nodes[parent],
        a = p.a + random(p.b - p.a + 1),
        b = a + random(p.b - a + 1);
      nodes.push({ id, parent, a, b });
    }
    const raw = nodes.map((n) => ({
      traceId: tid(1),
      spanId: sid(n.id + 1),
      parentId: n.parent === null ? null : sid(n.parent + 1),
      clockId: 'clock',
      service: 'api',
      name: 'op' + n.id,
      layer: 'server',
      start: stamp(n.a),
      end: stamp(n.b),
    }));
    const sample = analyzeSpans(
      tid(1),
      raw.sort((a, b) => a.start.localeCompare(b.start)),
    );
    const children = new Map(),
      times = new Map();
    for (const s of sample.spans) {
      if (!children.has(s.parentId)) children.set(s.parentId, []);
      children.get(s.parentId).push(s);
    }
    for (const s of sample.spans) times.set(s.spanId, childTiming(s, children.get(s.spanId) ?? []));
    const sweep = elapsedExposure(sample.spans, children, times);
    const outside = Array(nodes.length).fill(0),
      own = Array(nodes.length).fill(0);
    for (let t = 0; t < 36; t++) {
      const open = nodes.filter((n) => n.a <= t && n.b > t);
      const tips = open.filter((n) => !open.some((s) => s.parent === n.id));
      const families = tips.map((n) => {
        const ids = [];
        while (n) {
          ids.push(n.id);
          n = nodes[n.parent];
        }
        return ids;
      });
      for (const n of nodes) if (families.every((ids) => ids.includes(n.id))) outside[n.id]++;
      if (tips.length === 1) own[tips[0].id]++;
    }
    for (const n of nodes) {
      const got = sweep.get(sid(n.id + 1));
      assert.equal(got.branchMs, outside[n.id] / 1e6);
      assert.equal(got.selfMs, own[n.id] / 1e6);
    }
  }
});

function permute(values) {
  if (!values.length) return [[]];
  return values.flatMap((v, i) => permute(values.filter((_, j) => j !== i)).map((p) => [v, ...p]));
}
const cells = (starts, lengths) =>
  Array.from({ length: 140 }, (_, x) =>
    Number(starts.some((s, i) => s <= x && x < s + lengths[i])),
  ).reduce((n, x) => n + x, 0);

test('replay matches exact exhaustive assignments, and the wider fanout envelope contains every possible matching', () => {
  for (const n of [2, 3, 4, 5, 6]) {
    for (let trial = 0; trial < 5; trial++) {
      const a = layout(Array.from({ length: n }, () => [random(50), random(25), 'same role']));
      const b = layout(Array.from({ length: n }, () => [random(50), random(25), 'same role']));
      const aa = a.calls.map((c) => c.start),
        bb = b.calls.map((c) => c.start),
        da = a.calls.map((c) => c.length),
        db = b.calls.map((c) => c.length);
      const observed = cells(bb, db),
        baseline = cells(aa, da),
        values = [];
      for (const p of permute(Array.from({ length: n }, (_, i) => i))) {
        const inverse = [];
        for (let i = 0; i < n; i++) inverse[p[i]] = db[i];
        values.push(
          (cells(
            bb,
            p.map((i) => da[i]),
          ) -
            baseline +
            observed -
            cells(aa, inverse)) /
            2e6,
        );
      }
      const lo = Math.min(...values),
        hi = Math.max(...values),
        got = replay(a, b);
      assert.ok(got.spacing[0] <= lo + 1e-12 && got.spacing[1] >= hi - 1e-12);
      if (n <= 4) assert.deepEqual(got.spacing, [lo, hi]);
      assert.ok(Math.abs(got.spacing[0] + got.lengths[1] + got.gap - (b.elapsed - a.elapsed)) < 1e-12);
      assert.ok(Math.abs(got.spacing[1] + got.lengths[0] + got.gap - (b.elapsed - a.elapsed)) < 1e-12);
      const back = replay(b, a);
      assert.ok(Math.abs(got.spacing[0] + back.spacing[1]) < 1e-12);
    }
  }
});

function observed(store, run, opts = {}) {
  const base = epoch + BigInt(run) * 1000000000n,
    serial = opts.serial ?? false;
  const make = (id, parent, name, lo, hi, layer, attrs = []) =>
    span(id, {
      traceId: tid(run),
      ...(parent && { parentSpanId: sid(parent) }),
      name,
      startTimeUnixNano: String(base + BigInt(lo) * 1000000n),
      endTimeUnixNano: String(base + BigInt(hi) * 1000000n),
      attributes: [field('tracecode.layer', layer), ...attrs],
    });
  const root = make(1, 0, 'Click button', 0, serial ? 155 : 85, 'ui', [
    ...(opts.named ? [field('tracecode.feature', 'price')] : []),
    field('tracecode.ui.action', opts.label ?? 'Get quote'),
    field('code.file.path', 'button.html'),
    field('code.line.number', 1),
    field('code.column.number', opts.col ?? 1),
    ...(opts.badHash ? [field('tracecode.source.sha256', '0'.repeat(64))] : []),
  ]);
  const nodes = [
    root,
    make(2, 1, 'Coordinate', 1, serial ? 151 : 81, 'server'),
    make(3, 2, 'Rates', 1, 81, 'database'),
    make(4, 2, 'Stock', serial ? 81 : 1, serial ? 151 : 71, 'server'),
  ];
  if (opts.wrongShape) nodes.push(make(5, 2, 'Stock', 2, 3, 'server'));
  if (opts.outside) nodes[3].endTimeUnixNano = String(base + 500000000n);
  const groups = nodes.map((s, i) => {
    const r = pack([s], 'quote').resourceSpans[0];
    if (!opts.noClock || (opts.partial && i !== 3))
      r.resource.attributes.push(
        field(
          'service.instance.id',
          opts.mixed && i === 3 ? 'other-machine' : 'fixture-secret-instance',
        ),
      );
    return r;
  });
  const payload = { resourceSpans: groups };
  if (!opts.dry) assert.deepEqual(store.ingest(payload), {});
  return payload;
}
const report = (s, run, more) => query('investigate_trace', s, { traceId: tid(run), ...more });
test('the same request refreshes for late history, recovers from a busy reader and keeps timing out of a queued visual request', async (t) => {
  const { store, root, write } = memory(t);
  write('button.html', '<button>Quote</button>');
  const snapshot = await snapshotProject(root);
  let once = true,
    release;
  const project = {
    id: 'timing-brief',
    snapshot,
    archive: {
      store,
      readQuery(name, args) {
        if (once) {
          once = false;
          throw new Error('Busy');
        }
        return query(name, store, args);
      },
    },
  };
  const briefs = new ProjectBriefs(project);
  try {
    for (let i = 1; i <= 5; i++) observed(store, i, { named: true });
    observed(store, 20, { named: true, serial: true });
    const selection = { kind: 'interaction', traceId: tid(20) },
      args = { selection, task: 'Why is this slower?' };
    const busy = await briefs.prepare(args);
    assert.ok(busy.notes.some((n) => n.includes('Historical timing was unavailable')));
    const thin = await briefs.prepare(args);
    assert.equal(thin.brief.performance.coverage[0].references, 5);
    assert.deepEqual(thin.brief.performance.findings, []);
    for (let i = 6; i <= 9; i++) observed(store, i, { named: true });
    project.archive.readQuery = (name, input) =>
      new Promise((resolve) => {
        release = () => resolve(query(name, store, input));
      });
    const updating = briefs.prepare(args);
    const visual = briefs.prepare({
      selection,
      task: 'Change only the padding on the selected button.',
    });
    release();
    const result = await updating,
      appearance = await visual;
    assert.notEqual(result.id, thin.id);
    assert.equal(result.brief.performance.findings[0].name, 'Coordinate');
    assert.equal(result.brief.performance.coverage[0].references, 9);
    assert.equal(appearance.brief.performance, undefined);
  } finally {
    await briefs.close();
    await snapshot.close();
  }
});
test('repeated-call exposure describes the group and cannot be assigned to one selected occurrence', (t) => {
  const { store } = memory(t);
  for (let i = 1; i <= 9; i++) {
    const base = epoch + BigInt(i) * 1000000000n,
      d = i === 9 ? 60 : 10,
      wire = pack([
        span(1, {
          traceId: tid(i),
          name: 'Checkout',
          startTimeUnixNano: String(base),
          endTimeUnixNano: String(base + BigInt(2 * d + 10) * 1000000n),
          attributes: [field('tracecode.feature', 'repeat')],
        }),
        ...[0, 1].map((n) =>
          span(2 + n, {
            traceId: tid(i),
            parentSpanId: sid(1),
            name: 'Read stock',
            startTimeUnixNano: String(base + BigInt(n * d) * 1000000n),
            endTimeUnixNano: String(base + BigInt((n + 1) * d) * 1000000n),
          }),
        ),
      ]);
    wire.resourceSpans[0].resource.attributes.push(field('service.instance.id', 'repeat-worker'));
    assert.deepEqual(store.ingest(wire), {});
  }
  const finding = report(store, 9).findings.find((f) => f.operation === 'Read stock');
  assert.equal(finding.evidence.visibility.population, 'all-route-calls');
  assert.equal(finding.evidence.visibility.exposedMs, 120);
  assert.equal(finding.evidence.visibility.typicalExposedMs, 20);
  assert.deepEqual(report(store, 9, { timingSpanId: sid(2) }).findings, []);
});
test('unnamed control cohorts require the same captured implementation, column, label and valid source', (t) => {
  const { store, write } = memory(t);
  write('button.html', '<button>Quote</button>');
  for (let i = 1; i <= 8; i++) observed(store, i);
  observed(store, 9, { label: 'Other' });
  observed(store, 10, { col: 2 });
  observed(store, 11, { badHash: true });
  observed(store, 12, { serial: true });
  const result = report(store, 12, { timingSpanId: sid(2) });
  assert.equal(result.history.basis, 'verified-control');
  assert.equal(result.history.referenceRuns, 8);
  const item = result.findings[0];
  assert.equal(item.operation, 'Coordinate');
  assert.deepEqual(item.evidence.spacingEffectMs, [70, 70]);
  assert.deepEqual(item.evidence.durationEffectMs, [0, 0]);
  assert.equal(item.evidence.uncoveredChangeMs, 0);
  assert.equal(item.evidence.baselineTraceId, tid(8));
  assert.deepEqual(item.evidence.pair.calls.map((c) => c.name).sort(), ['Rates', 'Stock']);
  assert.deepEqual(report(store, 12, { timingSpanId: sid(3) }).findings, []);
  assert.throws(() => report(store, 12, { timingSpanId: sid(99) }), /absent/);
  write('button.html', '<button>Changed version</button>');
  observed(store, 13, { serial: true });
  assert.equal(report(store, 13).history.referenceRuns, 0);
  assert.equal(report(store, 11).history.stop, 'unnamed-target');
});
test('replay abstains for uncertain clocks, changed workloads, outside windows and thin history', (t) => {
  const { store, write } = memory(t);
  write('button.html', '<button>Quote</button>');
  for (let i = 1; i <= 7; i++) observed(store, i, { named: true });
  for (const [i, opts] of [
    { noClock: true },
    { mixed: true },
    { noClock: true, partial: true },
    { wrongShape: true },
    { outside: true },
  ].entries()) {
    observed(store, 8 + i, { serial: true, named: true, ...opts });
    assert.ok(!report(store, 8 + i).findings.some((f) => f.kind === 'overlap_loss'));
  }
  assert.equal(report(store, 5).history.referenceRuns, 4);
});
test('faithful archived replays enrich clock evidence and invalidate warmed history without moving retention order', (t) => {
  const { store, write } = memory(t);
  write('button.html', '<button>Quote</button>');
  const old = [];
  for (let run = 1; run <= 8; run++) {
    const payload = observed(store, run, { named: true, noClock: true, serial: run === 8 });
    for (const record of decodeExport(payload).records) {
      const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
      store.sql
        .prepare('UPDATE spans SET capture=3,digest=? WHERE trace=? AND id=?')
        .run(digest, record.traceId, record.spanId);
    }
    old.push(store.sql.prepare('SELECT touched FROM traces WHERE id=?').get(tid(run)).touched);
  }
  assert.ok(!report(store, 8).findings.some((f) => f.kind === 'overlap_loss'));
  for (let run = 1; run <= 8; run++) observed(store, run, { named: true, serial: run === 8 });
  const result = report(store, 8);
  assert.equal(result.findings[0].kind, 'overlap_loss');
  assert.ok(!JSON.stringify(store.records(tid(8))).includes('fixture-secret-instance'));
  for (let run = 1; run <= 8; run++)
    assert.equal(
      store.sql.prepare('SELECT touched FROM traces WHERE id=?').get(tid(run)).touched,
      old[run - 1],
    );
  const conflict = observed(store, 8, { named: true, serial: true, mixed: true, dry: true });
  assert.equal(store.ingest(conflict).partialSuccess.rejectedSpans, '1');
});

test('the timing focus survives unrelated errors above the report limit and retains the actual matched coordinator', (t) => {
  const { store, write } = memory(t);
  write('button.html', '<button>Quote</button>');
  for (let i = 1; i <= 9; i++) observed(store, i, { named: true, serial: i === 9 });
  const base = epoch + 9000000000n;
  const extra = Array.from({ length: 16 }, (_, i) =>
    span(20 + i, {
      traceId: tid(9),
      parentSpanId: sid(1),
      name: 'Unrelated error ' + i,
      status: { code: 2 },
      startTimeUnixNano: String(base + 2000000n),
      endTimeUnixNano: String(base + 3000000n),
    }),
  );
  const wire = pack(extra, 'quote');
  wire.resourceSpans[0].resource.attributes.push(
    field('service.instance.id', 'fixture-secret-instance'),
  );
  assert.deepEqual(store.ingest(wire), {});
  assert.equal(report(store, 9).findings.filter((f) => f.kind === 'terminal_error').length, 12);
  assert.equal(report(store, 9, { timingSpanId: sid(2) }).findings[0].kind, 'overlap_loss');
});

test('a repeated coordinator without a unique workload match cannot claim a scheduling change', (t) => {
  const { store, write } = memory(t);
  write('button.html', '<button>Quote</button>');
  for (let i = 1; i <= 8; i++) {
    const payload = observed(store, i, { named: true, serial: i === 8, dry: true });
    for (const old of payload.resourceSpans.slice(1)) {
      const group = structuredClone(old),
        s = group.scopeSpans[0].spans[0],
        id = parseInt(s.spanId, 16);
      s.spanId = sid(10 + id);
      if (id > 2) s.parentSpanId = sid(12);
      if (id === 4)
        group.resource.attributes = group.resource.attributes.filter(
          (a) => a.key !== 'service.instance.id',
        );
      payload.resourceSpans.push(group);
    }
    assert.deepEqual(store.ingest(payload), {});
  }
  assert.ok(!report(store, 8).findings.some((f) => f.kind === 'overlap_loss'));
});

test('an earlier capture with an omitted binary batch count can be enriched once without overwriting a recorded count', (t) => {
  const { store } = memory(t);
  const producer = span(1, { kind: 4 }),
    consumer = span(2, { kind: 5, traceId: tid(2), links: [{ traceId: tid(1), spanId: sid(1) }] });
  assert.deepEqual(store.ingest(pack([producer, consumer])), {});
  store.sql.exec('UPDATE spans SET capture=3');
  const get = () => query('get_linked_execution', store, { traceId: tid(1), spanId: sid(1) });
  assert.equal(get().workers[0].scope, 'boundary');
  const batch = { ...consumer, attributes: [field('messaging.batch.message_count', 4)] };
  assert.deepEqual(store.ingest(pack([producer, batch])), {});
  assert.deepEqual(get().workers[0].reasons, ['consumer reported 4 messages']);
  assert.equal(store.ingest(pack([consumer])).partialSuccess.rejectedSpans, '1');
});
