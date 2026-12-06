import { interpretTask } from '../lib/coding/task-intent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSpans } from '../lib/analysis.js';
import { interactionEvidence } from '../lib/coding/execution-evidence.js';
import { distinctAnchors, packSource } from '../lib/coding/evidence-budget.js';
import { workflowSummary } from '../lib/coding/workflow-summary.js';
import { runtimeSourcePaths } from '../lib/studio/telemetry-paths.js';
import { tid, sid } from './fixtures.js';
const digest = 'a'.repeat(64);
const snapshot = {
  files: new Map(
    ['ui.tsx', 'controller.go', 'ledger.sql', 'paint.ts', 'other.ts'].map((file) => [
      file,
      { hash: digest },
    ]),
  ),
};
function operation(id, parent, layer, source, start, end, extra = {}) {
  return {
    traceId: tid(1),
    spanId: sid(id),
    parentId: parent ? sid(parent) : null,
    service: 'checkout',
    layer,
    name: 'operation ' + id,
    status: 'unset',
    start: String(start * 1e6).padStart(20, '0'),
    end: String(end * 1e6).padStart(20, '0'),
    ...(source && {
      source: { file: source, line: 2, captureHash: digest, verification: 'runtime-hash' },
    }),
    ...extra,
  };
}
test('focused evidence follows retained parents and failed descendants without including a sibling failure', () => {
  const data = [
    operation(1, 0, 'ui', 'ui.tsx', 0, 100),
    operation(2, 1, 'server', 'controller.go', 2, 98),
    operation(3, 2, 'middleware', null, 3, 40),
    operation(4, 3, 'database', 'ledger.sql', 4, 10, { httpStatus: 503 }),
    operation(5, 1, 'ui', 'other.ts', 80, 90, { status: 'error' }),
    operation(6, 0, 'internal', 'paint.ts', 10, 15, { status: 'error' }),
  ];
  const trace = analyzeSpans(tid(1), data);
  const focused = interactionEvidence(trace, { spanId: sid(2) }, snapshot, () => {});
  assert.equal(focused.recording.errors, 1);
  assert.deepEqual(
    new Set(focused.seeds.map((s) => s.file)),
    new Set(['ui.tsx', 'controller.go', 'ledger.sql']),
  );
  assert.equal(focused.seeds[0].focused, true);
  const notes = [];
  const action = interactionEvidence(trace, {}, snapshot, (n) => notes.push(n), trace.spans[0]);
  assert.equal(action.recording.operations, 5);
  assert.equal(action.recording.errors, 2);
  assert.ok(!action.recording.branch.some((s) => s.includes('paint.ts')));
  assert.ok(notes.some((n) => n.includes('excluded')));
});
test('a failure without verified source points only to its nearest verified caller', () => {
  const bad = operation(4, 3, 'database', 'ledger.sql', 8, 12, { status: 'error' });
  bad.source.captureHash = 'b'.repeat(64);
  const trace = analyzeSpans(tid(1), [
    operation(1, 0, 'ui', 'ui.tsx', 0, 20),
    operation(2, 1, 'server', 'controller.go', 1, 19),
    operation(3, 2, 'http', null, 6, 15),
    bad,
  ]);
  const basis = interactionEvidence(trace, {}, snapshot, () => {});
  assert.deepEqual(basis.recording.failureSites, [
    {
      spanId: sid(4),
      operation: 'operation 4',
      file: 'controller.go',
      line: 2,
      relation: 'nearest verified caller',
    },
  ]);
  assert.ok(basis.seeds.every((s) => s.file !== 'ledger.sql' && !s.terminal));
});
test('elapsed-time ranking uses interval union and withholds comparisons across clocks', () => {
  const spans = [
    operation(1, 0, 'ui', 'ui.tsx', 0, 120),
    operation(2, 1, 'server', 'controller.go', 0, 100),
    operation(3, 2, 'database', 'ledger.sql', 10, 70),
    operation(4, 2, 'database', 'ledger.sql', 30, 90),
  ];
  let result = interactionEvidence(analyzeSpans(tid(1), spans), {}, snapshot, () => {});
  assert.equal(result.recording.uncovered.ms, 60);
  assert.equal(result.recording.uncovered.spanId, sid(3));
  spans[2].service = 'remote';
  spans[3].end = String(210e6).padStart(20, '0');
  result = interactionEvidence(analyzeSpans(tid(1), spans), {}, snapshot, () => {});
  assert.notEqual(result.recording.uncovered?.spanId, sid(2));
});
test('cyclic inputs cannot fabricate an observed branch or loop while selecting a failure', () => {
  const trace = analyzeSpans(tid(1), [
    operation(1, 2, 'server', 'controller.go', 1, 3, { status: 'error' }),
    operation(2, 1, 'internal', null, 2, 3),
  ]);
  const notes = [];
  const result = interactionEvidence(trace, { spanId: sid(1) }, snapshot, (n) => notes.push(n));
  assert.equal(result.recording.operations, 1);
  assert.deepEqual(result.recording.branch, []);
  assert.equal(result.recording.uncovered, null);
  assert.ok(notes.some((n) => n.includes('cyclic')));
});
test('exact byte allocation retains shared ownership, skips unaffordable lines and reports uncovered sites', () => {
  const seeds = [
    { file: 'one', anchor: 1, trace: 'A', layer: 'ui', tier: 0 },
    { file: 'one', anchor: 1, trace: 'B', layer: 'ui', tier: 2 },
    { file: 'two', anchor: 1, trace: 'C', layer: 'database', tier: 1, terminal: true },
    { file: 'huge', anchor: 1, trace: 'D', tier: 1, layer: 'server', terminal: true },
  ];
  const anchors = distinctAnchors(seeds, 384, () => {}),
    docs = new Map([
      ['one', { lines: ['éé'] }],
      ['two', { lines: ['体'] }],
      ['huge', { lines: ['x'.repeat(600)] }],
    ]);
  const ledger = ['huge', 'one', 'two'].map((file) => ({
    file,
    first: 1,
    last: 1,
    anchors: [1],
    depth: 0,
    reasons: ['observed'],
  }));
  const result = packSource(ledger, docs, anchors, 'Selected', 90);
  assert.ok(Buffer.byteLength(result.content) <= 90);
  assert.equal(result.count, 2);
  assert.deepEqual(result.evidence, {
    sourceBackedTraces: 4,
    inlineTraces: 3,
    verifiedFailureSites: 2,
    inlineFailureSites: 1,
  });
});
test('shared workflow branch suffixes expand to the exact ordered evidence and earn their byte cost', () => {
  const tail = [
    'Validate order · src/api/validate.go:28',
    'Reserve stock · src/warehouse/stock.go:52',
    'Write inventory · db/migrations/reserve.sql:17',
  ];
  const steps = Array.from({ length: 12 }, (_, i) => ({
    label: 'Item ' + i,
    traceId: tid(i + 1),
    layers: ['ui', 'server', 'database'],
    path: ['Click ' + i + ' · app.ts:' + i, ...tail],
  }));
  steps[0].path[0] += ' [Path 1]';
  const rows = workflowSummary(steps),
    dict = new Map(
      rows
        .filter((s) => /^Path \d+ ·/.test(s))
        .map((s) => [s.slice(0, s.indexOf(' · ')), s.slice(s.indexOf(' · ') + 3)]),
    );
  assert.equal(dict.size, 1);
  assert.ok(!dict.has('Path 1'));
  const expanded = rows
    .filter((s) => s.startsWith('   Observed branch · '))
    .map((s) =>
      s
        .slice('   Observed branch · '.length)
        .replace(/\[(Path \d+)\]$/, (text, key) => dict.get(key) ?? text),
    );
  assert.deepEqual(
    expanded,
    steps.map((s) => s.path.join(' → ')),
  );
  const unshared = [
    'Workflow steps in recorded order',
    ...steps.flatMap((s, i) => [
      i + 1 + '. ' + s.label + ' · ' + s.layers.join(', ') + ' · trace ' + s.traceId,
      '   Observed branch · ' + s.path.join(' → '),
    ]),
  ];
  assert.ok(Buffer.byteLength(rows.join('\n')) < Buffer.byteLength(unshared.join('\n')));
  assert.deepEqual(workflowSummary(steps.slice(0, 1)), unshared.slice(0, 3));
});
test('a foreign build path requires matching content and a unique longest suffix', () => {
  const h = 'c'.repeat(64),
    paths = runtimeSourcePaths({
      files: new Map(['a/lib/store.go', 'b/lib/store.go', 'receipt.cs'].map((f) => [f, { hash: h }])),
    });
  assert.equal(paths('/work/a/lib/store.go'), 'a/lib/store.go');
  assert.equal(paths('C:\\build\\b\\lib\\store.go', h), 'b/lib/store.go');
  assert.equal(paths('/build/lib/store.go', h), '');
  assert.equal(paths('/build/b/lib/store.go'), '');
  assert.equal(paths('/elsewhere/receipt.cs', 'd'.repeat(64)), '');
  assert.equal(paths('file:///tmp/receipt.cs', h), 'receipt.cs');
  assert.equal(paths('/missing/../receipt.cs', h), '');
});

test('coverage preserves the captured denominator when working source is withheld or a cap is reached', () => {
  const out = packSource([], new Map(), [], 'Selected', 4096, true, [
    { trace: 'A', file: 'ledger.sql', anchor: 3, terminal: true },
  ]);
  assert.equal(out.evidence.inlineFailureSites, 0);
  assert.equal(out.evidence.verifiedFailureSites, 0);
  assert.equal(out.evidence.capturedFailureSites, 1);
  assert.equal(out.evidence.capturedTraces, 1);
});

test('Windows build prefixes preserve casing when it distinguishes equal-content paths', () => {
  const h = 'e'.repeat(64),
    files = ['app/worker/Service.cs', 'App/Worker/service.cs', 'tests/worker/Service.cs'];
  const find = runtimeSourcePaths({ files: new Map(files.map((f) => [f, { hash: h }])) });
  assert.equal(find('C:/Build/APP/WORKER/SERVICE.CS', h), '');
  assert.equal(find('C:/Build/app/worker/Service.cs', h), files[0]);
  assert.equal(find('C:/Build/TESTS/WORKER/SERVICE.CS', h), files[2]);
  assert.equal(find('/build/TESTS/WORKER/SERVICE.CS', h), '');
});

test('the requested investigation takes priority over backend nouns and an explicit focus still wins', () => {
  const ctx = { recording: { errors: 1, layers: ['database', 'server'] } };
  for (const request of [
    'Diagnose the failing order ledger query.',
    'Could you please troubleshoot the database transaction and API response?',
    'I need you to find out why the SQL validation failed.',
  ]) {
    const focus = interpretTask(request, 'auto', ctx);
    assert.equal(focus.intent, 'diagnose');
    assert.ok(focus.runtime);
  }
  assert.equal(
    interpretTask('Explain how the database middleware caches the SQL query.', 'auto', ctx).intent,
    'explain',
  );
  assert.equal(interpretTask('Diagnose the query', 'backend', ctx).intent, 'backend');
  assert.notEqual(interpretTask('Change the label to “Diagnose”.', 'auto').intent, 'diagnose');
});
