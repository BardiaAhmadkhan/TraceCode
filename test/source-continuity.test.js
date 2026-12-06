import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import path from 'node:path';
import { linkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { workspace, field, pack, span, tid, sid } from './fixtures.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { packetRead, formatHandoff } from '../lib/coding/packet-mcp.js';
import { WorkingSources } from '../lib/coding/working-sources.js';
import { SourceContinuity } from '../lib/coding/source-continuity.js';
import { TaskSearch } from '../lib/coding/task-search.js';
import { checkRecording } from '../lib/coding/review.js';
import { expectedAction } from '../lib/coding/review-action.js';
import { changeImpact } from '../lib/impact.js';
import { Store } from '../lib/store.js';
import { CodingDesk } from '../lib/coding/controller.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
async function project(t, entries) {
  const files = workspace(t);
  for (const [file, data] of Object.entries(entries)) files.write(file, data);
  const snapshot = await snapshotProject(files.root),
    store = new Store({ root: files.root, db: ':memory:' });
  const p = {
    id: 'continuity',
    snapshot,
    targets: [],
    archive: { store },
    run: { id: 'live', interactions: [] },
  };
  const desk = new ProjectBriefs(p);
  t.after(async () => {
    await desk.close();
    store.close();
    await snapshot.close();
  });
  return { ...files, p, desk, store };
}
const selected = (file, line, column) => ({ kind: 'source', file, line, column });
const sample = {
  'page.html':
    '<main>\n<button id="reserve">Reserve a room</button>\n<button id="refund">Refund</button>\n</main>',
  'amount.ts': 'export function settle(amount:number){\n  return amount * 2;\n}\n',
  'receipt.go': 'package receipt\nfunc finishReceipt() {}\n',
};
test('a follow-up carries revised source, qualified selections and fresh dependencies; published evidence stays pinned', async (t) => {
  const { p, desk, write, root } = await project(t, sample);
  const task = 'Explain this selection.',
    selection = {
      kind: 'group',
      items: [
        selected('page.html', 2, 2),
        selected('amount.ts', 2, 11),
        selected('receipt.go', 2, 7),
      ].map((selection) => ({ selection })),
    };
  const earlier = await desk.prepare({ task, selection });
  writeFileSync(
    path.join(p.snapshot.parent, earlier.id + '.json'),
    JSON.stringify({ root, packet: earlier, task }),
  );
  write(
    'page.html',
    '<header>Rooms</header>\n' + sample['page.html'].replace('Reserve a room', 'Confirm booking'),
  );
  write(
    'amount.ts',
    "import {newRate} from './rates.js';\n" + sample['amount.ts'].replace('* 2', '* newRate'),
  );
  write('rates.ts', 'export const newRate = 3;');
  renameSync(path.join(root, 'receipt.go'), path.join(root, 'completed.go'));
  const live = await desk.prepare({ task, selection });
  assert.notEqual(live.id, earlier.id);
  assert.deepEqual(
    live.continuity.locations.map((l) => [l.currentFile, l.currentLine, l.method]),
    [
      ['page.html', 3, 'control'],
      ['amount.ts', 2, 'declaration'],
      ['completed.go', 2, 'moved'],
    ],
  );
  for (const marker of ['Confirm booking', '* newRate', 'export const newRate', 'finishReceipt'])
    assert.ok(live.content.includes(marker), marker);
  assert.match(formatHandoff(live, task), /Earlier receipt.go:2:7 → current completed.go:2:7/);
  assert.throws(() => packetRead(p.snapshot.parent, earlier.id), /Source changed|ENOENT/);
  const chat = new ChatWorkspace({ project: p, signal: new AbortController().signal, gate: {} });
  try {
    chat.prime(live.inlineRanges, live.inlineFragments);
    assert.equal(
      chat.reads.selection.get('completed.go'),
      live.ledger.find((r) => r.file === 'completed.go').hash,
    );
    assert.equal(
      chat.reads.selection.get('page.html'),
      live.ledger.find((r) => r.file === 'page.html').hash,
    );
  } finally {
    await chat.close();
  }
});
test('rewritten declarations stay within their original owner, and ambiguous replacements are withheld', async (t) => {
  const cases = [
    [
      'double.html',
      '<button id="buy">First</button>',
      '<button id="buy">A</button><button id="buy">B</button>',
      1,
      2,
      null,
    ],
    [
      'owner.ts',
      'class A { pay(){return 1;} }\nclass B { pay(){return 1;} }',
      'class B { pay(){return 1;} }',
      1,
      18,
      null,
    ],
    [
      'ambiguous.py',
      'def total():\n    return 5',
      'def total():\n    return 8\ndef total():\n    return 9',
      2,
      8,
      null,
    ],
    [
      'rules.css',
      '@media print {\n  .value { color: red; }\n}',
      '.value { color: red; }\n@media print {\n  .value { color: blue; }\n}',
      2,
      6,
      ['rule', 3],
    ],
    [
      'price.py',
      'class Retail:\n    def price(self):\n        return 2\nclass Trade:\n    def price(self):\n        return 2',
      'class Trade:\n    def price(self):\n        return 2\nclass Retail:\n    def price(self):\n        return 7',
      3,
      10,
      ['declaration', 5],
    ],
    [
      'row.html',
      '<section id="cart"><button>Save</button></section>',
      '<section id="cart"><i>Saved</i></section>',
      1,
      24,
      null,
    ],
    [
      'stable.rs',
      'fn emit() {\n    println!("hello");\n}',
      '// trace\nfn emit() {\n    println!("hello");\n}',
      2,
      8,
      ['line', 3],
    ],
  ];
  const { p, write } = await project(
    t,
    Object.fromEntries(cases.map(([file, before]) => [file, before])),
  );
  for (const [file, , after] of cases) write(file, after);
  const view = new WorkingSources(p.snapshot).refresh(),
    align = new SourceContinuity(p.snapshot, view);
  for (const [file, , , anchor, column, expected] of cases) {
    const hit = align.map({ file, anchor, column });
    assert.deepEqual(hit ? [hit.method, hit.seed.anchor] : null, expected, file);
  }
});
test('one-to-many moves, hard links and files inside protected folders never become matches', async (t) => {
  const { p, root, write, desk } = await project(t, { 'single.go': sample['receipt.go'] });
  renameSync(path.join(root, 'single.go'), path.join(root, 'other.go'));
  write('duplicate.go', sample['receipt.go']);
  write('.claude/settings.json', '{"reservedword":"ivoryBeacon"}');
  write('node_modules/pkg/file.js', 'const ivoryBeacon=1;');
  linkSync(path.join(root, 'other.go'), path.join(root, 'hardlink.go'));
  const catalog = new WorkingSources(p.snapshot);
  const current = catalog.refresh();
  assert.deepEqual([...current.files.keys()], ['duplicate.go']);
  // Restore two regular copies and verify that neither is presented as the move.
  unlinkSync(path.join(root, 'hardlink.go'));
  const s = new SourceContinuity(p.snapshot, catalog.refresh());
  assert.equal(s.map({ file: 'single.go', anchor: 2 }), null);
  const q = await desk.prepare({ task: 'Explain this item', selection: selected('single.go', 2) });
  assert.equal(q.continuity.unresolved, 1);
  assert.equal(q.ledger.length, 0);
  assert.deepEqual((await desk.prepare({ task: 'Find ivoryBeacon' })).ledger, []);
});
test('warm retrieval updates postings for additions, removals and same-size replacements and invalidates wording choices', async (t) => {
  const { p, desk, root, write } = await project(t, {
    'billing.html': '<h2>Billing</h2>\n<button>Pay now</button>',
    'lookup.js': 'const ivoryBeacon=21;',
    'unrelated.go': 'package untouched',
  });
  const ask = () => desk.prepare({ task: 'Rename “Pay now” to “Submit payment”.' });
  const first = await ask();
  assert.equal(first.brief.wordingChoice, undefined);
  const catalog = new WorkingSources(p.snapshot),
    search = new TaskSearch(catalog.refresh());
  search.index();
  const kept = search.documents.find((d) => d.file === 'unrelated.go');
  const before = kept.blocks.map((i) => search.blocks[i]);
  write('checkout.html', '<h2>Checkout</h2>\n<button>Pay now</button>');
  write('lookup.js', 'const otherMarker=21;');
  const multiple = await ask();
  assert.deepEqual(multiple.brief.wordingChoice.options.map((o) => o.label).sort(), [
    'Billing',
    'Checkout',
  ]);
  const choice = multiple.brief.wordingChoice.options.find((o) => o.label === 'Checkout');
  assert.ok(choice.workingHash);
  assert.equal(choice.captureHash, undefined);
  const picked = await desk.prepare({
    task: 'Explain this item',
    selection: { kind: 'source', origin: 'wording', ...choice },
  });
  assert.equal(picked.ledger[0].file, 'checkout.html');
  search.update(catalog.refresh());
  assert.ok(kept.blocks.every((i, j) => search.blocks[i] === before[j]));
  assert.equal(search.find('ivoryBeacon', 'general', new Set(), new Set()).length, 0);
  const controller = new CodingDesk({ require: () => p }, () => {}, p.snapshot.parent);
  controller.briefs = desk;
  try {
    const file = await controller.call('file', {
      project: p.id,
      file: choice.file,
      expectedHash: choice.workingHash,
    });
    assert.equal(file.hash, choice.workingHash);
    assert.match(file.text, /Checkout/);
    await assert.rejects(
      controller.call('file', { project: p.id, file: 'unlisted.ts' }),
      /current request/,
    );
    write('checkout.html', '<h2>Tickets</h2>\n<button>Book</button>');
    await assert.rejects(
      controller.call('file', { project: p.id, file: choice.file, expectedHash: choice.workingHash }),
      /changed/i,
    );
    assert.throws(
      () =>
        desk.prepare({
          task: 'Explain this',
          selection: { kind: 'source', origin: 'wording', ...choice },
        }),
      /wording changed/i,
    );
    unlinkSync(path.join(root, 'billing.html'));
    const gone = await ask();
    assert.equal(gone.brief.wordingChoice, undefined);
    assert.ok(!gone.ledger.some((r) => r.file === 'billing.html'));
  } finally {
    await controller.close();
  }
});
test('a unique unchanged block survives a large rewrite across twelve source formats, while a copied block has no single successor', async (t) => {
  const languages = {
    c: ['int invoice(int price) {', 'int ', '//'],
    cpp: ['int invoice(int price) {', 'int ', '//'],
    java: ['class Invoice { int total(int price) {', 'int ', '//'],
    go: ['package ledger\nfunc invoice(price int) int {', 'var ', '//'],
    rs: ['fn invoice(price: i32) -> i32 {', 'let ', '//'],
    cs: ['class Invoice { int Total(int price) {', 'int ', '//'],
    php: ['<?php function invoice($price) {', '$', '//'],
    rb: ['def invoice(price)', '', '#'],
    sql: ['WITH invoice AS (SELECT 10 AS price),', '', '--'],
    kt: ['fun invoice(price: Int): Int {', 'val ', '//'],
    swift: ['func invoice(_ price: Int) -> Int {', 'let ', '//'],
    ts: ['function invoice(price: number) {', 'const ', '//'],
  };
  const cases = {},
    targets = {};
  for (const [ext, [open, decl]] of Object.entries(languages)) {
    const file = 'invoice.' + ext;
    const names = ['gross', 'fees', 'tax', 'credits', 'net', 'paid', 'due'];
    const rows =
      ext === 'sql'
        ? names.map(
            (n, i) => n + ' AS (SELECT ' + (i + 1) + ' AS amount FROM invoice)' + (i === 6 ? '' : ','),
          )
        : names.map((n, i) => '  ' + decl + n + ' = ' + (i + 1) + (ext === 'go' ? '' : ' ;'));
    const last =
      ext === 'sql'
        ? 'SELECT amount FROM due;'
        : ext === 'rb'
          ? '  due\nend'
          : ext === 'rs'
            ? '  due\n}'
            : '  return ' +
              (ext === 'php' ? '$due' : 'due') +
              ';\n}' +
              (['cs', 'java'].includes(ext) ? ' }' : '');
    cases[file] = open + '\n' + rows.join('\n') + '\n' + last;
    targets[file] = open.split('\n').length + 4;
  }
  const { p, write } = await project(t, cases);
  const header = (file) =>
    Array.from(
      { length: 180 },
      (_, i) => languages[file.split('.').at(-1)][2] + ' other control ' + i,
    ).join('\n');
  for (const file of Object.keys(cases)) write(file, header(file) + '\n' + cases[file]);
  const catalog = new WorkingSources(p.snapshot);
  let resolver = new SourceContinuity(p.snapshot, catalog.refresh());
  for (const file of Object.keys(cases)) {
    const hit = resolver.map({ file, anchor: targets[file], column: 7 });
    assert.equal(hit?.method, 'context', file);
    assert.equal(hit.seed.anchor, 180 + targets[file]);
  }
  write('invoice.c', header('invoice.c') + '\n' + cases['invoice.c'] + '\n' + cases['invoice.c']);
  resolver = new SourceContinuity(p.snapshot, catalog.refresh());
  assert.equal(resolver.map({ file: 'invoice.c', anchor: targets['invoice.c'], column: 7 }), null);
});
test('two selected positions on the same long line keep distinct Unicode columns following a nearby edit', async (t) => {
  const widgets = [
    '<button data-handler="reserveRoom">Reserve now</button>',
    '<button data-handler="releaseRoom">Release now</button>',
  ];
  const first = '<main>🌱' + ' '.repeat(200) + widgets[0] + ' '.repeat(2200) + widgets[1] + '</main>';
  const { p, write, desk } = await project(t, { 'rooms.html': first });
  const next = first.replace('🌱', '🌱 🌍 updated');
  write('rooms.html', next);
  const selection = {
    kind: 'group',
    items: widgets.map((w) => ({ selection: selected('rooms.html', 1, first.indexOf(w) + 1) })),
  };
  const result = await desk.prepare({ task: 'Explain these two controls', selection, budget: 4096 });
  assert.deepEqual(
    result.continuity.locations.map((r) => [r.method, r.currentColumn]),
    widgets.map((w) => ['excerpt', next.indexOf(w) + 1]),
  );
  const handoff = formatHandoff(result, 'Explain these controls');
  for (const w of widgets) assert.ok(handoff.includes('current rooms.html:1:' + (next.indexOf(w) + 1)));
  const duplicate = first.replace(widgets[1], widgets[0]);
  write('rooms.html', duplicate);
  const resolver = new SourceContinuity(p.snapshot, new WorkingSources(p.snapshot).refresh());
  assert.equal(
    resolver.map({ file: 'rooms.html', anchor: 1, column: first.indexOf(widgets[0]) + 1 }),
    null,
  );
});
test('the in-memory search fallback removes deleted rows, reuses slots and rediscovers edited wording', async (t) => {
  const { p, root, write } = await project(t, {
    'settings.html': '<h1>Tools</h1>\n<button>Export totals</button>',
    'limits.ts': 'export const ledgerQuota=100;',
  });
  const original = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.startsWith('CREATE VIRTUAL TABLE passage')) throw Error('FTS unavailable');
    return original.call(this, sql);
  });
  const catalog = new WorkingSources(p.snapshot),
    search = new TaskSearch(catalog.refresh());
  const find = (task) => search.find(task, 'general', new Set(), new Set());
  assert.equal(find('Rename “Export totals” to “Send totals”.')[0].file, 'settings.html');
  const slots = search.blocks.length;
  unlinkSync(path.join(root, 'settings.html'));
  unlinkSync(path.join(root, 'limits.ts'));
  write('reports.html', '<h1>Reports</h1>\n<button>Print tickets</button>');
  search.update(catalog.refresh());
  assert.deepEqual(find('Find ledgerQuota'), []);
  assert.equal(find('Rename “Print tickets” to “Print receipts”.')[0].file, 'reports.html');
  assert.ok(search.blocks.length <= slots);
  assert.equal(search.indexed, 1);
});
function operation(trace, id, parent, feature, name, source, failed = false, kind = 1) {
  const attributes = [
    field('tracecode.layer', parent ? 'server' : 'ui'),
    ...(feature ? [field('tracecode.feature', feature)] : []),
  ];
  if (source)
    attributes.push(
      field('code.file.path', source.file),
      field('code.line.number', source.line),
      field('code.column.number', source.column),
      field('tracecode.source.sha256', source.hash),
    );
  return span(id, {
    traceId: tid(trace),
    ...(parent && { parentSpanId: sid(parent) }),
    kind,
    name,
    attributes,
    ...(failed && { status: { code: 2 } }),
  });
}
test('feature rechecks pin both action roots, follow source movement, exclude independent failures and observe late children', async (t) => {
  const { p, store, write } = await project(t, {
    'page.html': sample['page.html'],
    'service.ts': 'export const booking=1;',
  });
  const point = { file: 'page.html', line: 2, column: 1, hash: p.snapshot.files.get('page.html').hash },
    other = { ...point, line: 3 },
    service = { file: 'service.ts', line: 1, column: 1, hash: p.snapshot.files.get('service.ts').hash };
  store.ingest(
    pack([
      operation(1, 1, 0, 'desk', 'Click button', point),
      operation(1, 2, 1, null, 'Reserve', service),
      operation(1, 3, 0, 'desk', 'Click button', other),
      operation(1, 4, 3, null, 'Account'),
      operation(1, 7, 0, 'separate', 'Click button', other),
      operation(1, 8, 7, 'desk', 'Loose operation', service),
    ]),
  );
  const features = changeImpact(
    store,
    'service.ts',
    service.hash,
    [{ first: 1, last: 1 }],
    [tid(1)],
  ).features;
  const feature = features.find((f) => f.feature === 'desk');
  assert.equal(feature.checkRootSpanId, sid(1));
  write(
    'page.html',
    '<header>New</header>\n' + sample['page.html'].replace('Reserve a room', 'Confirm booking'),
  );
  const target = expectedAction(store, feature, p.snapshot);
  assert.equal(target.line, 3);
  store.ingest(
    pack([
      operation(2, 1, 0, 'desk', 'Click button', { ...target, line: 4 }),
      operation(2, 2, 1, null, 'Account', null, true),
      operation(3, 1, 0, 'desk', 'Click button', target),
      operation(3, 2, 1, null, 'Reserve', service),
      operation(3, 3, 0, 'desk', 'Click button', { ...target, line: 4 }),
      operation(3, 4, 3, null, 'Account', null, true),
      operation(3, 5, 1, null, 'Unattributed subscriber', null, true, 5),
    ]),
  );
  const check = {
    project: p.id,
    run: p.run.id,
    feature: 'desk',
    before: tid(1),
    rootSpanId: feature.checkRootSpanId,
    target,
  };
  p.run.interactions = [tid(2)];
  assert.equal(checkRecording(p, check).phase, 'waiting');
  p.run.interactions.unshift(tid(3));
  const clean = checkRecording(p, check);
  assert.deepEqual(
    [clean.baseline.operations, clean.current.operations, clean.current.errors, clean.paths.changed],
    [2, 2, 0, 0],
  );
  assert.deepEqual(clean.outside, { before: 4, after: 3 });
  store.ingest(pack([operation(3, 6, 2, null, 'Charge', null, true)]));
  const later = checkRecording(p, check);
  assert.equal(later.afterRoot, clean.afterRoot);
  assert.equal(later.current.errors, 1);
  assert.equal(later.paths.added, 1);
  assert.equal(checkRecording(p, { ...check, rootSpanId: undefined }).phase, 'unavailable');
});

test('a nested click requires its verified enclosing control and label and a changed recording never verifies new execution', async (t) => {
  const { p, store, write, desk } = await project(t, { 'page.html': sample['page.html'] });
  const original = {
    file: 'page.html',
    line: 2,
    column: 1,
    hash: p.snapshot.files.get('page.html').hash,
  };
  const capture = (n, label, point) => {
    const root = operation(n, 1, 0, 'rooms', 'Click span');
    root.attributes.push(field('tracecode.ui.action', label));
    const owner = operation(n, 2, 1, null, 'Annotated ancestor button', point);
    owner.attributes[0] = field('tracecode.layer', 'ui');
    store.ingest(pack([root, owner]));
  };
  capture(1, 'Choose room', original);
  write(
    'page.html',
    '<!-- today -->\n' + sample['page.html'].replace('Reserve a room', 'Confirm booking'),
  );
  const target = expectedAction(store, { checkTraceId: tid(1), checkRootSpanId: sid(1) }, p.snapshot);
  assert.equal(target.ancestor, true);
  assert.equal(target.line, 3);
  capture(2, 'Other action', target);
  capture(3, 'Choose room', target);
  const check = {
    project: p.id,
    run: p.run.id,
    feature: 'rooms',
    before: tid(1),
    rootSpanId: sid(1),
    target,
  };
  p.run.interactions = [tid(2)];
  assert.equal(checkRecording(p, check).phase, 'waiting');
  p.run.interactions.unshift(tid(3));
  assert.equal(checkRecording(p, check).after, tid(3));
  const packet = await desk.prepare({
    task: 'Explain the recorded action',
    selection: { kind: 'interaction', traceId: tid(1), rootSpanId: sid(1) },
  });
  assert.equal(packet.metrics.evidence.capturedTraces, 1);
  assert.equal(packet.metrics.evidence.sourceBackedTraces, 0);
  assert.match(packet.content, /Confirm booking/);
});
