import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { Store } from '../lib/store.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { resolvePick } from '../lib/coding/review.js';
import { buildSelection } from '../lib/coding/selection.js';
import { recentRecording } from '../lib/coding/recording-match.js';
import { wordingControl } from '../lib/coding/wording-control.js';
import { field, span, pack, tid, sid } from './fixtures.js';
const firstButton = '<button id="billing"><span>Save changes</span></button>';
const secondButton = '<button aria-label="Save changes" id="profile">Account</button>';
const markup = firstButton + ' '.repeat(150) + secondButton;
async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-action-roots-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const files = {
    'page.html': '\uFEFF<h1>Settings 🌱</h1>\r\n' + markup + '\r\n<footer>Save changes</footer>',
    'billing.go': 'package app\nfunc saveBilling() {}',
    'profile.go': 'package app\nfunc saveProfile() {}',
    'profile.sql': 'UPDATE profiles SET revision = revision + 1;',
    'shared.go': 'package app\nfunc persist() {}',
  };
  for (const [file, body] of Object.entries(files)) await writeFile(path.join(root, file), body);
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  const store = new Store({ root, db: ':memory:' });
  t.after(() => store.close());
  const projects = {
    id: 'settings',
    snapshot,
    archive: { store },
    targets: [],
    run: { id: 'preview', interactions: [tid(1), tid(2)] },
  };
  function op(trace, id, parent, layer, name, file, line, column, options = {}) {
    return span(id, {
      traceId: tid(trace),
      ...(parent && { parentSpanId: sid(parent) }),
      name,
      kind: options.kind ?? 1,
      ...(options.status && { status: { code: 2 } }),
      attributes: [
        field('tracecode.layer', layer),
        ...(!parent && layer === 'ui' ? [field('tracecode.feature', 'settings.save')] : []),
        ...(file
          ? [
              field('code.file.path', file),
              field('code.line.number', line),
              ...(column ? [field('code.column.number', column)] : []),
              field('tracecode.source.sha256', snapshot.files.get(file).hash),
            ]
          : []),
        ...(options.http ? [field('http.response.status_code', options.http)] : []),
      ],
    });
  }
  const button = (trace, id, col) => op(trace, id, 0, 'ui', 'Click Save changes', 'page.html', 2, col);
  const second = markup.indexOf(secondButton) + 1;
  const spans = [
    button(1, 1, 1),
    op(1, 2, 1, 'server', 'Save billing', 'billing.go', 2, 1, { http: 503 }),
    button(1, 3, second),
    op(1, 4, 3, 'server', 'Save profile', 'profile.go', 2, 1),
    op(1, 5, 4, 'database', 'Write profile', 'profile.sql', 1, 1),
    op(1, 6, 0, 'internal', 'Detached poll', null, 0, 0, { status: true }),
    op(1, 7, 3, 'consumer', 'Subscriber', null, 0, 0, { kind: 5 }),
    op(1, 8, 7, 'internal', 'Subscription failure', null, 0, 0, { status: true }),
    button(2, 1, second),
    op(2, 2, 1, 'server', 'Save profile', 'profile.go', 2, 1),
    op(2, 3, 2, 'database', 'Write profile', 'profile.sql', 1, 1, { http: 409 }),
    op(1, 9, 2, 'server', 'Common helper', 'shared.go', 2, 1),
    op(1, 10, 4, 'server', 'Common helper', 'shared.go', 2, 1),
  ];
  assert.deepEqual(store.ingest(pack(spans)), {});
  const pick = (column) => ({
    kind: 'source',
    file: 'page.html',
    line: 2,
    column,
    captureHash: snapshot.files.get('page.html').hash,
  });
  return { p: projects, second, pick, op };
}
test('source position and causal ancestry distinguish duplicate controls, detached failures and independent roots', async (t) => {
  const { p, second, pick } = await setup(t);
  const identify = (q, sel, diag = false) => recentRecording(p, q, sel, diag);
  const base = identify('Why is this stuck?', pick(second));
  assert.deepEqual([base.traceId, base.rootSpanId], [tid(1), sid(3)]);
  const failed = identify('Why is this stuck?', pick(second), true);
  assert.deepEqual([failed.traceId, failed.rootSpanId], [tid(2), sid(1)]);
  const other = identify('Explain Save changes', pick(1), true);
  assert.deepEqual([other.traceId, other.rootSpanId], [tid(1), sid(1)]);
  assert.equal(identify('Explain Save changes', null), null);
  assert.equal(identify('Explain Save changes', { kind: 'source', file: 'page.html', line: 2 }), null);
  assert.equal(identify('Explain Save changes', pick(second + 1)), null);
  assert.equal(
    identify('Why is this stuck?', { kind: 'source', file: 'shared.go', line: 2, column: 1 }),
    null,
  );
  const picked = resolvePick(p, {
    run: 'preview',
    src: {
      file: 'page.html',
      line: 2,
      column: second,
      hash: p.snapshot.files.get('page.html').hash,
      feature: 'settings.save',
    },
  });
  assert.equal(picked.selection.rootSpanId, sid(3));
  const actual = buildSelection(p, picked.selection, 4096, 'related');
  assert.ok(actual.ledger.some((r) => r.file === 'profile.sql'));
  assert.ok(!actual.ledger.some((r) => r.file === 'billing.go'));
  assert.throws(
    () => buildSelection(p, { ...picked.selection, rootSpanId: sid(4) }),
    /action.*available/,
  );
  const desk = new ProjectBriefs(p);
  t.after(() => desk.close());
  const packet = await desk.prepare({
    task: 'Could you tell me how this works?',
    selection: pick(second),
  });
  assert.deepEqual(
    [packet.brief.recording.traceId, packet.brief.recording.rootSpanId],
    [tid(1), sid(3)],
  );
  assert.ok(packet.content.includes('UPDATE profiles'));
  assert.ok(!packet.content.includes('saveBilling') && !packet.content.includes('Detached poll'));
});
test('wording follows its verified static control through an attribute or a nested text node and never borrows the next control', async (t) => {
  const { p, second, pick } = await setup(t);
  const firstText = { ...pick(markup.indexOf('Save changes') + 1), origin: 'wording' };
  const secondText = { ...pick(markup.lastIndexOf('Save changes') + 1), origin: 'wording' };
  assert.deepEqual(wordingControl(p.snapshot, firstText), { line: 2, column: 1 });
  assert.deepEqual(wordingControl(p.snapshot, secondText), { line: 2, column: second });
  assert.equal(recentRecording(p, 'What happens here?', firstText, false).rootSpanId, sid(1));
  assert.equal(recentRecording(p, 'What happens here?', secondText, false).rootSpanId, sid(3));
  assert.equal(wordingControl(p.snapshot, { ...firstText, line: 3, column: 10 }), null);
  assert.equal(wordingControl(p.snapshot, { ...firstText, captureHash: '0'.repeat(64) }), null);
  assert.equal(wordingControl(p.snapshot, { ...firstText, column: firstButton.length + 9 }), null);
});
test('a bounded attribution search abstains when unseen ancestry could change which action owns a location', async (t) => {
  const { p, op } = await setup(t);
  const spans = [op(3, 1, 0, 'ui', 'Click Save changes', 'page.html', 2, 1)];
  for (let i = 0; i < 70; i++)
    spans.push(op(3, 2 + i, 1, 'server', 'Common helper', 'shared.go', 2, 1));
  assert.deepEqual(p.archive.store.ingest(pack(spans)), {});
  p.run.interactions.unshift(tid(3));
  const pick = { kind: 'source', file: 'shared.go', line: 2, column: 1 };
  assert.equal(recentRecording(p, 'Explain Save changes', pick, true), null);
});

test('a directly annotated ancestor binds a nested click and an explicit operation stays within its action', async (t) => {
  const { p, op, pick } = await setup(t);
  const nested = firstButton.indexOf('<span>') + 1;
  const spans = [
    op(4, 1, 0, 'ui', 'Click Span', 'page.html', 2, nested),
    op(4, 2, 1, 'ui', 'Annotated ancestor button', 'page.html', 2, 1),
    op(4, 3, 1, 'server', 'Save billing', 'billing.go', 2, 1),
  ];
  assert.deepEqual(p.archive.store.ingest(pack(spans)), {});
  p.run.interactions = [tid(4)];
  const label = { ...pick(markup.indexOf('Save changes') + 1), origin: 'wording' };
  assert.equal(recentRecording(p, 'What happens here?', label, false)?.rootSpanId, sid(1));
  assert.throws(
    () =>
      buildSelection(p, { kind: 'interaction', traceId: tid(1), rootSpanId: sid(3), spanId: sid(2) }),
    /different recorded action/,
  );
});

test('recorded-action selection agrees with an independently generated parent-forest oracle', async (t) => {
  const { p, op, pick } = await setup(t);
  const columns = [2, 9, 18, 27, 41, 60, 89];
  const truth = [],
    observations = [];
  let state = 87123;
  function draw(n) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % n;
  }
  const order = [];
  for (let index = 0; index < 18; index++) {
    const trace = 10 + index;
    order.push(tid(trace));
    const used = new Set();
    for (let branch = 0; branch < 4; branch++) {
      let which = draw(columns.length);
      while (used.has(which)) which = (which + 1) % columns.length;
      used.add(which);
      const root = branch * 20 + 1,
        column = columns[which];
      observations.push(op(trace, root, 0, 'ui', 'Click Save changes', 'page.html', 2, column));
      const nodes = [root];
      let failed = false;
      for (let step = 1; step <= 7; step++) {
        const parent = nodes[draw(nodes.length)],
          id = root + step,
          error = draw(17) === 0;
        if (error) failed = true;
        observations.push(
          op(trace, id, parent, 'server', 'Local operation', 'profile.go', 2, 1, {
            http: error ? 503 : 200,
          }),
        );
        nodes.push(id);
      }
      observations.push(
        op(trace, root + 8, root, 'worker', 'Independent consumer', null, 0, 0, { kind: 5 }),
        op(trace, root + 9, root + 8, 'worker', 'Independent error', null, 0, 0, { status: true }),
      );
      truth.push({ column, traceId: tid(trace), rootSpanId: sid(root), failed });
    }
    observations.push(
      op(trace, 91, 0, 'internal', 'Detached error', null, 0, 0, { status: true }),
      op(trace, 92, 93, 'internal', 'Unrooted error', null, 0, 0, { status: true }),
      op(trace, 93, 92, 'internal', 'Unrooted parent', null, 0, 0),
    );
  }
  assert.deepEqual(p.archive.store.ingest(pack(observations)), {});
  for (const sequence of [order, [...order].reverse()]) {
    p.run.interactions = sequence;
    for (const column of columns) {
      const eligible = sequence.flatMap((id) =>
        truth.filter((b) => b.traceId === id && b.column === column),
      );
      for (const diagnose of [false, true]) {
        const expected = (diagnose && eligible.find((b) => b.failed)) || eligible[0];
        const actual = recentRecording(p, 'What went on here?', pick(column), diagnose);
        assert.deepEqual(
          [actual?.traceId, actual?.rootSpanId],
          [expected?.traceId, expected?.rootSpanId],
        );
      }
    }
  }
});
