import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from '../lib/store.js';
import { AnalysisReader } from '../lib/analysis-reader.js';
import { chooseChecks } from '../lib/reasoning/check-plan.js';
import { RecordedOutcomes } from '../lib/reasoning/outcomes.js';
import { sourceEvidence } from '../lib/reasoning/source-evidence.js';
import { selectionSites } from '../lib/reasoning/project-context.js';
import { assessReasoning } from './assess-reasoning.js';
import { workspace, pack, span, tid, sid, field } from './fixtures.js';
import { createHash } from 'node:crypto';
const hash = (s) => createHash('sha256').update(s).digest('hex');

test('source selection, version recommendations and observed changes reach the real coding desk', async () => {
  const r = await assessReasoning();
  assert.deepEqual(r.qualifiedColumn, ['Exceptional reading']);
  assert.equal(r.crowdedTargets, 2);
  assert.equal(r.reviewedQuote, true);
  assert.equal(r.reviewedCheck, true);
  assert.deepEqual(r.currentFileActions, ['Archive seats', 'Open seating']);
  assert.equal(r.handoffIncludesRare, true);
  assert.deepEqual(r.comparisons, [{ before: 200, after: 503 }]);
  assert.equal(r.scope, 'file');
  assert.equal(r.staleActions, 0);
  assert.equal(r.staleChecked, true);
  assert.deepEqual(r.jointChecks, ['Book available slot']);
  assert.equal(r.jointCoverage, 2);
  assert.equal(r.sampledJointActions, 109);
});

test('bounded check planning matches exhaustive subset enumeration for revision, verification, overlap and effort', () => {
  let seed = 31017;
  function pick(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  }
  const compare = (a, b) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  };
  const score = (actions) => {
    const all = new Set(),
      direct = new Set(),
      reviewed = new Set(),
      strong = new Set();
    for (const a of actions)
      for (const p of a.paths) {
        all.add(p.site);
        if (p.verification !== 'workspace-at-ingest') strong.add(p.site);
        if (p.side !== 'before') {
          reviewed.add(p.site);
          if (p.verification !== 'workspace-at-ingest') direct.add(p.site);
        }
      }
    return [all.size, direct.size, reviewed.size, -actions.length, strong.size];
  };
  for (let round = 0; round < 110; round++) {
    const n = 1 + pick(8),
      sites = 1 + pick(7),
      limit = 1 + pick(4);
    const actions = Array.from({ length: n }, (_, t) => ({
      traceId: tid(t + 1),
      rootSpanId: sid(t + 1),
      label: 'Reserve',
      paths: Array.from({ length: 1 + pick(sites + 1) }, () => ({
        site: pick(sites),
        side: ['before', 'after', 'current'][pick(3)],
        verification: ['runtime-hash', 'map-content', 'workspace-at-ingest'][pick(3)],
      })),
    }));
    let best = score([]);
    for (let subset = 1; subset < 1 << n; subset++) {
      const plan = actions.filter((_, i) => subset & (1 << i));
      if (plan.length <= limit && compare(score(plan), best) > 0) best = score(plan);
    }
    const result = chooseChecks(actions, sites, limit);
    assert.deepEqual(
      score(result.checks.map((c) => actions.find((a) => a.traceId === c.traceId))),
      best,
    );
    assert.equal(result.directReviewed, best[1]);
    assert.equal(result.reviewed, best[2]);
  }
  // One historical action covers both edits. Two independently observed newer
  // actions have stronger evidence at both positions.
  const a = (trace, side, sites) => ({
    traceId: tid(trace),
    rootSpanId: sid(1),
    label: 'Same label',
    paths: sites.map((site) => ({ site, side, verification: 'runtime-hash' })),
  });
  assert.deepEqual(
    chooseChecks([a(1, 'before', [0, 1]), a(2, 'after', [0]), a(3, 'after', [1])], 2).checks.map(
      (c) => c.traceId,
    ),
    [tid(2), tid(3)],
  );
});

const old = hash('earlier'),
  next = hash('result'),
  rootHash = hash('unchanged control');
const basis = {
  file: 'server.js',
  before: { hash: old, first: 3, last: 3 },
  after: { hash: next, first: 5, last: 5 },
};
function recorded(side, id, value, opt = {}) {
  const root = {
    traceId: tid(opt.trace ?? id),
    spanId: sid(1),
    kind: 1,
    layer: 'ui',
    service: 'app',
    name: 'Click',
    controlLabel: 'Reserve',
    source: {
      file: 'page.html',
      line: 1,
      column: opt.controlColumn ?? 3,
      captureHash: opt.rootHash ?? rootHash,
      verification: opt.rootVerification ?? 'runtime-hash',
    },
  };
  const hit = {
    traceId: root.traceId,
    spanId: sid(opt.span ?? 2),
    kind: 1,
    layer: 'http',
    service: opt.service ?? 'bookings',
    name: opt.name ?? 'POST booking',
    source: {
      file: 'server.js',
      line: side === 'before' ? 3 : 5,
      column: opt.column ?? 11,
      captureHash: side === 'before' ? old : next,
      verification: opt.verification ?? 'runtime-hash',
    },
    status: opt.status ?? (typeof value === 'string' ? value : 'unset'),
    ...(typeof value === 'number' && { httpStatus: value }),
  };
  return { entry: root, path: [root, hit], steps: ['parent'] };
}
test('outcome comparisons preserve mixed responses and withhold contradictory identities, missing results and shared executions', () => {
  const build = (pairs, site = basis) => {
    const engine = new RecordedOutcomes(new Set(), (v) => v);
    for (const [side, id, value, options] of pairs)
      engine.observe(0, site, side, recorded(side, id, value, options));
    return engine.comparisons();
  };
  const start = ['before', 1, 200],
    end = ['after', 2, 503];
  const [pair] = build([start, end, ['after', 3, 200], ['after', 3, 200]]);
  assert.equal(pair.before.value, 200);
  assert.equal(pair.after.value, 'mixed');
  assert.equal(pair.after.runs, 2);
  assert.equal(pair.after.observations, 2);
  assert.deepEqual(
    pair.after.examples.map((e) => e.value),
    [200, 503],
  );
  assert.equal(pair.after.examples[1].spanId, sid(2));
  const wrapped = build([
    ['before', 1, 200, { status: 'ok' }],
    ['after', 2, 200, { status: 'error' }],
  ]);
  assert.deepEqual(
    wrapped.map((p) => [p.metric, p.before.value, p.after.value]),
    [['status', 'ok', 'error']],
  );
  for (const options of [
    { controlColumn: 4 },
    { controlColumn: 0 },
    { rootHash: old },
    { rootVerification: 'workspace-at-ingest' },
    { column: 12 },
    { verification: 'workspace-at-ingest' },
    { name: 'GET booking' },
    { service: 'refunds' },
    { trace: 1 },
  ])
    assert.deepEqual(build([start, [...end, options]]), []);
  assert.deepEqual(build([start, ['after', 2, 200]]), []);
  assert.deepEqual(
    build([
      ['before', 1, 'unset'],
      ['after', 2, 'error'],
    ]),
    [],
  );
  assert.deepEqual(build([start, ['after', 2, 'error']]), []);
  assert.deepEqual(build([start, end], { ...basis, after: { ...basis.after, last: 8 } }), []);
  assert.deepEqual(build([start, end], { ...basis, after: { ...basis.after, file: 'other.js' } }), []);
  assert.equal(
    build([
      ['before', 1, 'error'],
      ['after', 2, 'ok'],
    ])[0].metric,
    'status',
  );
});

test('whole-file evidence requires an explicit verified text ledger; broad and narrow targets remain distinct', () => {
  const row = {
    file: 'code.js',
    hash: next,
    first: 1,
    last: 400,
    anchors: [1],
    reasons: ['Selected whole file'],
  };
  const packet = {
    selection: {
      kind: 'group',
      items: [
        { selection: { kind: 'file', file: 'code.js', captureHash: old } },
        { selection: { kind: 'source', file: 'code.js', line: 1, captureHash: next } },
        { selection: { kind: 'file', file: 'pic.png' } },
      ],
    },
    wholeFiles: ['code.js'],
    ledger: [row],
  };
  const p = { snapshot: { files: new Map([['code.js', { hash: old }]]) } };
  const r = selectionSites(packet, p);
  assert.deepEqual(r.sites[0], {
    file: 'code.js',
    scope: 'file',
    current: { hash: next, first: 1, last: 400 },
  });
  assert.deepEqual(r.sites[1].current, { hash: next, first: 1, last: 1 });
  assert.equal(r.sites.length, 2);
  assert.equal(selectionSites({ ...packet, ledger: [] }, p).sites.length, 0);
  assert.equal(selectionSites({ ...packet, wholeFiles: [] }, p).sites.length, 1);
});
test('column seeks work for old read-only archives and large off-thread reads, and cover a rare column in the same trace', async (t) => {
  const files = workspace(t),
    db = path.join(files.root, 'archive.sqlite'),
    body = 'function use(){ return 9; }\n';
  files.write('line.js', body);
  const opts = { root: files.root, db };
  let store = new Store(opts),
    reader;
  try {
    const value = hash(body),
      site = [{ file: 'line.js', current: { hash: value, first: 1, last: 1, columns: [[22, 23]] } }];
    const child = (i, col) =>
      span(i, {
        traceId: tid(1),
        parentSpanId: sid(1),
        attributes: [
          field('code.file.path', 'line.js'),
          field('code.line.number', 1),
          field('code.column.number', col),
          field('tracecode.source.sha256', value),
        ],
      });
    store.ingest(
      pack([
        span(1, {
          attributes: [field('tracecode.layer', 'ui'), field('tracecode.ui.action', 'Check value')],
        }),
        ...Array.from({ length: 137 }, (_, i) => child(i + 2, 3)),
        child(144, 22),
      ]),
    );
    const query =
      "EXPLAIN QUERY PLAN SELECT record,capture,trace,id FROM spans WHERE file=? AND json_extract(record,'$.source.captureHash')=? AND json_extract(record,'$.source.line')=? AND json_extract(record,'$.source.column') IS NOT NULL AND json_extract(record,'$.source.column')>=? AND json_extract(record,'$.source.column')<? ORDER BY json_extract(record,'$.source.column'),trace,id LIMIT 17";
    assert.match(
      store.sql
        .prepare(query)
        .all('line.js', value, 1, 22, 23)
        .map((r) => r.detail)
        .join(' '),
      /SEARCH spans USING (?:COVERING )?INDEX spans_revision_column/,
    );
    store.ingest(pack([...Array.from({ length: 1050 }, (_, i) => child(200 + i, 3)), child(2000, 24)]));
    const late = [
      { file: 'line.js', current: { hash: value, first: 1, last: 1, columns: [[24, 25]] } },
    ];
    store.sql.exec('DROP INDEX spans_revision_column');
    store.close();
    store = new Store({ ...opts, readOnly: true });
    assert.equal(sourceEvidence(store, site).checks[0].label, 'Check value');
    const incomplete = sourceEvidence(store, late);
    assert.equal(incomplete.coverage.covered, 0);
    assert.ok(incomplete.coverage.limitedBy.includes('legacy observation scan'));
    assert.equal(
      store.sql
        .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='spans_revision_column'")
        .get().n,
      0,
    );
    store.close();
    store = new Store(opts);
    assert.equal(sourceEvidence(store, late).checks[0].label, 'Check value');
    for (let j = 0; j < 4; j++)
      store.ingest(pack(Array.from({ length: 1010 }, (_, i) => span(i + 1, { traceId: tid(10 + j) }))));
    reader = new AnalysisReader(store, db);
    const direct = sourceEvidence(store, site);
    assert.deepEqual(await reader.sourceEvidence(site), direct);
    assert.ok(reader.worker);
  } finally {
    await reader?.close();
    store.close();
  }
});

test('the planner discloses a bounded frontier and collapses redundant executions without losing a late joint check', () => {
  const a = (i, sites) => ({
    label: String(i),
    traceId: tid(i + 1),
    rootSpanId: sid(1),
    paths: sites.map((site) => ({ site, side: 'current', verification: 'runtime-hash' })),
  });
  const pairs = [];
  for (let first = 0; first < 12; first++)
    for (let second = first + 1; second < 12; second++) pairs.push(a(pairs.length, [first, second]));
  const result = chooseChecks(pairs, 12);
  assert.equal(result.limited, true);
  assert.equal(result.checks.length, 4);
  assert.equal(result.covered.length, 8);
  const all = Array.from({ length: 12 }, (_, i) => i),
    mixed = [...pairs, a(99, all)];
  const joint = chooseChecks(mixed, 12);
  assert.equal(joint.limited, false);
  assert.deepEqual(
    joint.checks.map((c) => c.sites),
    [all],
  );
});
