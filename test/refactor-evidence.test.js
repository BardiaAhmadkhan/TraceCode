import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { renameSync, unlinkSync } from 'node:fs';
import { workspace, field, pack, span, tid, sid } from './fixtures.js';
import { Store } from '../lib/store.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { RefactorIndex, relocationGroup } from '../lib/coding/refactor-index.js';
import { WorkingSources } from '../lib/coding/working-sources.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { SourceContinuity } from '../lib/coding/source-continuity.js';
import { resolveSourceChoice } from '../lib/coding/source-choices.js';
import { CodingDesk } from '../lib/coding/controller.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { expectedAction } from '../lib/coding/review-action.js';

const sel = (file, line, column) => ({ kind: 'source', file, line, column });
const group = (items) => ({
  kind: 'group',
  items: items.map(([label, selection]) => ({ label, selection })),
});
async function fixture(t, initial) {
  const ws = workspace(t);
  for (const [file, text] of Object.entries(initial)) ws.write(file, text);
  const snapshot = await snapshotProject(ws.root);
  const p = { id: 'refactor', snapshot, targets: [] };
  const desk = new ProjectBriefs(p);
  t.after(async () => {
    await desk.close();
    await snapshot.close();
  });
  return {
    ...ws,
    p,
    desk,
    remove: (file) => unlinkSync(path.join(ws.root, file)),
    prepare: (selection, task = 'Explain the selected code') =>
      desk.prepare({ selection, task, scope: 'direct' }),
  };
}
const form = (caption) =>
  '<main>\n<form id="reservation-form">\n<button id="reserve" data-action="hold-room">' +
  caption +
  '</button>\n</form>\n</main>';
const method = (name, calc) =>
  'def ' +
  name +
  '(customer_id, rooms):\n    account = normalize_customer(customer_id)\n    return account.reserve(' +
  calc +
  ')\n';

test('a split component, an edited function and an indented block arrive in one current packet after their files move', async (t) => {
  const rows = [
    'let request = prepare_invoice(account);',
    'let gross = request.subtotal();',
    'let fees = calculate_fees(gross);',
    'let total = finalize_invoice(gross, fees);',
    'submit_invoice(account, total);',
  ];
  const f = await fixture(t, {
    'rooms.html': form('Reserve'),
    'ledger.py': method('book_room', 'rooms'),
    'invoice.rs': 'fn price() {\n' + rows.map((s) => '  ' + s).join('\n') + '\n}',
  });
  f.write('rooms.html', '<h1>Overview</h1>');
  f.write('views/booking.html', form('Hold this room'));
  f.remove('ledger.py');
  f.write('booking/reservations.py', method('book_room', 'rooms + 1'));
  f.write('invoice.rs', 'pub mod charge;');
  f.write('billing/charge.rs', 'fn charge() {\n' + rows.map((s) => '    ' + s).join('\n') + '\n}');
  const selection = group([
    ['Room', sel('rooms.html', 3, 1)],
    ['Price', sel('ledger.py', 3, 12)],
    ['Invoice', sel('invoice.rs', 4, 12)],
  ]);
  const q = await f.prepare(selection);
  assert.deepEqual(
    q.continuity.locations.map((v) => [v.currentFile, v.currentLine, v.currentColumn, v.method]),
    [
      ['views/booking.html', 3, 1, 'control'],
      ['booking/reservations.py', 1, 5, 'declaration'],
      ['billing/charge.rs', 4, 14, 'context'],
    ],
  );
  assert.deepEqual(
    new Set(q.ledger.map((r) => r.file)),
    new Set(['views/booking.html', 'booking/reservations.py', 'billing/charge.rs']),
  );
  assert.match(q.content, /Hold this room/);
  assert.match(q.content, /rooms \+ 1/);
  assert.match(formatHandoff(q, 'Explain'), /1\. Room · views\/booking.html:3:1/);
});
test('competing moves require an explicit, revision-checked destination and keep the other group member', async (t) => {
  const f = await fixture(t, { 'rooms.html': form('Reserve'), 'help.html': '<h1>Help</h1>' });
  f.write('rooms.html', '<main>Overview</main>');
  f.write('guest.html', '<h1>Guest bookings</h1>\n' + form('Guest hold'));
  f.write('staff.html', '<h1>Staff bookings</h1>\n' + form('Staff hold'));
  const selection = group([
    ['Reserve a room', sel('rooms.html', 3, 1)],
    ['Help', sel('help.html', 1, 1)],
  ]);
  const q = await f.prepare(selection, 'Change the selected controls');
  const lost = q.continuity.items.find((i) => i.unresolved);
  assert.deepEqual(
    lost.options.map((o) => [o.label, o.file, o.line]),
    [
      ['Guest bookings', 'guest.html', 4],
      ['Staff bookings', 'staff.html', 4],
    ],
  );
  assert.deepEqual(
    q.ledger.map((r) => r.file),
    ['help.html'],
  );
  assert.doesNotMatch(
    formatHandoff(q, 'Change the selected controls'),
    /Guest hold|Staff hold|guest\.html|staff\.html/,
  );
  const args = { revision: q.id, member: 0, option: 1 };
  assert.throws(() => resolveSourceChoice(f.p, q, { ...args, revision: 'expired' }), /changed/);
  assert.throws(() => resolveSourceChoice(f.p, q, { ...args, member: 1 }), /changed/);
  f.write('staff.html', '<h1>Staff bookings</h1>\n' + form('Revised hold'));
  assert.throws(() => resolveSourceChoice(f.p, q, args), /file changed/);
  const fresh = await f.prepare(selection, 'Change the selected controls');
  const selected = resolveSourceChoice(f.p, fresh, { ...args, revision: fresh.id });
  const resolved = group([
    ['Reserve a room', selected],
    ['Help', sel('help.html', 1, 1)],
  ]);
  const broad = await f.desk.prepare({
    selection: resolved,
    task: 'What does my chosen booking control say?',
  });
  assert.ok(!broad.ledger.some((r) => r.file === 'guest.html'));
  assert.doesNotMatch(formatHandoff(broad, 'Explain'), /Guest hold/);
  const named = await f.desk.prepare({
    selection: resolved,
    task: 'Also inspect guest.html:4 alongside this selected item.',
  });
  assert.ok(named.ledger.some((r) => r.file === 'guest.html'));
  const ready = await f.prepare(resolved);
  assert.deepEqual(new Set(ready.ledger.map((r) => r.file)), new Set(['staff.html', 'help.html']));
  f.write('staff.html', '<!-- new -->\n<h1>Staff bookings</h1>\n' + form('Latest chosen room'));
  const newer = await f.prepare(resolved);
  assert.match(newer.content, /Latest chosen room/);
  assert.equal(newer.continuity.items[0].current.line, 5);
  assert.doesNotMatch(JSON.stringify(newer), /Revised hold|Guest hold/);
  f.remove('staff.html');
  const gone = await f.prepare(resolved);
  assert.equal(gone.continuity.items[0].unresolved, true);
  assert.deepEqual(
    gone.ledger.map((r) => r.file),
    ['help.html'],
  );
});
test('shared names, pre-existing destinations, partial inventories and a product-to-test copy withhold uncertain code', async (t) => {
  const f = await fixture(t, {
    'old.html': '<button id="save">Save totals</button>',
    'existing.html': '<button id="save">Other feature</button>',
    'payments.py': method('bill', 'rooms'),
  });
  f.remove('old.html');
  f.write('new.html', '<button id="save">Save address</button>');
  f.write('existing.html', '<button id="save">Other address</button>');
  f.write('tests/mock.html', '<button id="save">Save totals</button>');
  f.remove('payments.py');
  f.write('tests/payments.py', method('bill', 'rooms'));
  const q = await f.prepare(sel('old.html', 1, 1));
  assert.equal(q.ledger.length, 0);
  assert.deepEqual(
    q.continuity.items[0].options.map((p) => p.file),
    ['new.html'],
  );
  assert.deepEqual((await f.prepare(sel('payments.py', 2, 5))).ledger, []);
  const current = new WorkingSources(f.p.snapshot).refresh();
  let called = false;
  assert.equal(
    new SourceContinuity(f.p.snapshot, { ...current, partial: true }).map(
      { file: 'old.html', anchor: 1, column: 1 },
      () => {
        called = true;
      },
    ),
    null,
  );
  assert.equal(called, false);
  f.write('giant.html', 'x'.repeat(2 * 1024 * 1024 + 1));
  const limited = await f.prepare(sel('old.html', 1, 1));
  assert.equal(limited.continuity.items[0].options, undefined);
});
test('merging distinct origins into one file uses each original revision, and multiple losses with the same identity abstain', async (t) => {
  const f = await fixture(t, {
    'invoice.ts': 'export function invoice(){\n  storeInvoiceAuditTrail();\n  return 1;\n}',
    'quote.ts': 'export function quote(){\n  refreshQuotedInventory();\n  return 2;\n}',
    'service.ts': 'export const unrelatedValue=1;',
  });
  f.write('invoice.ts', 'export {};');
  f.write('quote.ts', 'export {};');
  f.write(
    'service.ts',
    'export function quote(){\n  refreshQuotedInventory();\n  return 7;\n}\nexport function invoice(){\n  storeInvoiceAuditTrail();\n  return 5;\n}',
  );
  const q = await f.prepare(
    group([
      ['Invoice', sel('invoice.ts', 3, 5)],
      ['Quote', sel('quote.ts', 3, 5)],
    ]),
  );
  assert.deepEqual(
    q.continuity.items.map((v) => [v.index, v.current.file, v.current.line]),
    [
      [0, 'service.ts', 5],
      [1, 'service.ts', 1],
    ],
  );
  assert.match(q.content, /return 7;/);
  assert.match(q.content, /return 5;/);
  const dupe = await fixture(t, { 'a.py': method('save', 'rooms'), 'b.py': method('save', 'rooms+2') });
  dupe.remove('a.py');
  dupe.remove('b.py');
  dupe.write('c.py', method('save', 'rooms+3'));
  assert.deepEqual((await dupe.prepare(sel('a.py', 3, 12))).ledger, []);
});
test('an incomplete choice in a group preserves a separate valid source and cannot start a change', async (t) => {
  const f = await fixture(t, { 'help.html': '<h1>Help</h1>' });
  f.write('working.html', '<button>Launch mission</button>');
  const live = new WorkingSources(f.p.snapshot).refresh();
  const wording = {
    kind: 'source',
    origin: 'wording',
    file: 'working.html',
    line: 1,
    column: 9,
    workingHash: live.files.get('working.html').hash,
  };
  f.remove('working.html');
  const target = group([
    ['Launch', wording],
    ['Help', sel('help.html', 1, 1)],
  ]);
  const task = 'Change the selected controls',
    q = await f.prepare(target, task);
  assert.equal(q.continuity.items[0].index, 0);
  assert.deepEqual(
    q.ledger.map((r) => r.file),
    ['help.html'],
  );
  const desk = new CodingDesk({ require: () => f.p }, () => {}, f.p.snapshot.parent);
  desk.briefs = f.desk;
  desk.options = async () => ({ file: 'unused', settings: { mode: 'default' } });
  try {
    await assert.rejects(
      desk.call('chatSend', {
        provider: 'codex',
        project: f.p.id,
        task,
        revision: q.id,
        requestId: '0da4163f-b781-45c5-8d3a-f22cc8ddde12',
      }),
      /choose the current location/i,
    );
    assert.equal(desk.chat.history.list(f.p, 'codex').turns.length, 0);
  } finally {
    await desk.close();
  }
});
test('an isolated generic statement gives way to the original block, and a deleted block cannot bind to an unrelated routine', async (t) => {
  const before = [
    'fn invoice(gross: i32) -> i32 {',
    '  let fees = calculate_fees(gross);',
    '  let credit = estimate_credit(fees);',
    '  if credit < 0 {',
    '    return 0;',
    '  }',
    '  let total = finalize_invoice(fees, credit);',
    '  submit_invoice(total)',
    '}',
  ].join('\n');
  const f = await fixture(t, { 'ledger.rs': before });
  f.write('ledger.rs', 'fn other_feature(t: bool) -> i32 {\n  if t {\n    return 0;\n  }\n  1\n}');
  f.write('charge.rs', '// extracted\n' + before.replace('fn invoice', 'fn charge'));
  const location = sel('ledger.rs', 5, 5);
  let q = await f.prepare(location);
  assert.equal(q.continuity.items[0].current.file, 'charge.rs');
  assert.equal(q.continuity.items[0].current.line, 6);
  assert.ok(!q.ledger.some((r) => r.file === 'ledger.rs'));
  f.remove('charge.rs');
  q = await f.prepare(location);
  assert.deepEqual(q.ledger, []);
  assert.equal(q.continuity.unresolved, 1);
});
test('choosing one candidate preserves verified imports from another file', async (t) => {
  const old = "export function bookRoom(){\n  auditRoomBookings();\n  return 'old';\n}";
  const f = await fixture(t, { 'booking.ts': old });
  f.write('booking.ts', 'export {};');
  f.write('guest.ts', 'export const sharedTax=3;\n' + old.replace("'old'", "'guest'"));
  f.write('staff.ts', "import {sharedTax} from './guest.js';\n" + old.replace("'old'", 'sharedTax'));
  const q = await f.prepare(sel('booking.ts', 3, 5));
  const item = q.continuity.items[0];
  const chosen = resolveSourceChoice(f.p, q, {
    revision: q.id,
    member: 0,
    option: item.options.findIndex((o) => o.file === 'staff.ts'),
  });
  const packet = await f.desk.prepare({
    task: 'Explain how bookRoom calculates tax.',
    selection: chosen,
    scope: 'related',
  });
  assert.match(packet.content, /sharedTax=3/);
  assert.doesNotMatch(packet.content, /return 'guest'/);
});
test('file identity corroborates a small edited rename while a copied file needs content evidence', async (t) => {
  const f = await fixture(t, { 'before.css': '.book { color: blue; }' });
  const file = path.join(f.root, 'after.css');
  renameSync(path.join(f.root, 'before.css'), file);
  f.write('after.css', '.book { color: green; }');
  const current = new WorkingSources(f.p.snapshot).refresh();
  const q = await f.prepare(sel('before.css', 1, 3));
  if (
    f.p.snapshot.objectIds.get('before.css') &&
    f.p.snapshot.objectIds.get('before.css') === current.objectIds.get('after.css')
  ) {
    assert.match(q.content, /green/);
    assert.equal(q.continuity.items[0].current.file, 'after.css');
  } else assert.equal(q.continuity.items[0].options[0].file, 'after.css');
  const copied = await fixture(t, {
    'module.css': '.book { color: blue; }\n.rate { color: gray; }\n.tax { color: black; }',
  });
  copied.write('layout.css', '.book { color: green; }\n.rate { color: gray; }\n.tax { color: black; }');
  copied.remove('module.css');
  assert.match((await copied.prepare(sel('module.css', 1, 3))).content, /green/);
});
test('alternating between small language changes reuses the already checked revision pairs', async (t) => {
  const extensions = ['sql', 'rs', 'go', 'cpp', 'swift'],
    initial = {};
  for (const ext of extensions) initial['before.' + ext] = '// original source for ' + ext;
  const f = await fixture(t, initial);
  for (const ext of extensions) {
    f.remove('before.' + ext);
    f.write('after.' + ext, '// changed source for ' + ext);
  }
  const index = new RefactorIndex(f.p.snapshot, new WorkingSources(f.p.snapshot).refresh());
  const groups = extensions.map((ext) => index.group(relocationGroup('before.' + ext)));
  for (const [i, ext] of extensions.entries()) {
    const group = index.group(relocationGroup('before.' + ext));
    assert.ok(group);
    assert.equal(group, groups[i]);
    assert.equal(group.before.size, 1);
    assert.equal(group.after.size, 1);
  }
});
test('a replay follows a moved control to its current hash without attributing an earlier run to new code', async (t) => {
  const f = await fixture(t, { 'index.html': form('Reserve') });
  const store = new Store({ db: ':memory:', root: f.root });
  t.after(() => store.close());
  f.p.archive = { store };
  f.p.run = { id: 'run', interactions: [tid(1)] };
  const before = f.p.snapshot.files.get('index.html').hash;
  store.ingest(
    pack([
      span(1, {
        name: 'Click button',
        attributes: [
          field('tracecode.layer', 'ui'),
          field('tracecode.feature', 'rooms'),
          field('code.file.path', 'index.html'),
          field('code.line.number', 3),
          field('code.column.number', 1),
          field('tracecode.source.sha256', before),
        ],
      }),
    ]),
  );
  f.write('index.html', '<h1>Rooms overview</h1>');
  f.write('booking.html', '<h1>Bookings</h1>\n' + form('Hold'));
  const point = expectedAction(store, { checkTraceId: tid(1), checkRootSpanId: sid(1) }, f.p.snapshot);
  assert.equal(point.file, 'booking.html');
  assert.equal(point.line, 4);
  assert.notEqual(point.hash, before);
  const q = await f.prepare({ kind: 'interaction', traceId: tid(1), rootSpanId: sid(1) });
  assert.match(q.content, /Hold/);
  assert.equal(q.metrics.evidence.sourceBackedTraces, 0);
});
