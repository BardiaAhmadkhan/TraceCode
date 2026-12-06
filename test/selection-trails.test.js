import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { renameSync, unlinkSync } from 'node:fs';
import { workspace } from './fixtures.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { SelectionTrails } from '../lib/coding/selection-trails.js';
import { CodingDesk } from '../lib/coding/controller.js';
import { resolveSourceChoice } from '../lib/coding/source-choices.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';

const leaf = (file, line, column) => ({ kind: 'source', file, line, column });
const group = (...leaves) => ({
  kind: 'group',
  items: leaves.map((s) => ({ selection: s, label: s.file })),
});
const form = (id, caption, action = 'apply-order', panel = 'order-summary') =>
  '<main>\n<form id="checkout">\n<button id="' +
  id +
  '" data-action="' +
  action +
  '" aria-controls="' +
  panel +
  '">' +
  caption +
  '</button>\n</form>\n</main>';
const func = (name, value, one = 'verifyOrderEligibility', two = 'calculateOrderBalance') =>
  'export function ' +
  name +
  '(account:Account){\n  ' +
  one +
  '(account);\n  const amount = ' +
  two +
  '(account);\n  return amount + ' +
  value +
  ';\n}';
async function fixture(t, files) {
  const ws = workspace(t);
  for (const [f, body] of Object.entries(files)) ws.write(f, body);
  const snapshot = await snapshotProject(ws.root);
  const p = { id: 'sequence', snapshot, targets: [] },
    desk = new ProjectBriefs(p);
  t.after(async () => {
    await desk.close();
    await snapshot.close();
  });
  return {
    ...ws,
    p,
    desk,
    remove: (f) => unlinkSync(path.join(ws.root, f)),
    move: (a, b) => renameSync(path.join(ws.root, a), path.join(ws.root, b)),
    ask: (selection, opts = {}) =>
      desk.prepare({ selection, task: 'Explain this selected item', scope: 'direct', ...opts }),
  };
}
test('foreground selection follows successive verified revisions and ignores an exact copy restored at the old path', async (t) => {
  const original = form('reserve', 'Reserve now'),
    f = await fixture(t, {
      'index.html': original,
      'help.ts': 'export const helpText = "Need help?";',
    });
  const selected = group(leaf('index.html', 3, 1), leaf('help.ts', 1, 1));
  f.remove('index.html');
  f.write('booking.html', original.replace('Reserve now', 'Hold room'));
  const first = await f.ask(selected, { drafting: true });
  assert.match(first.content, /Hold room/);
  await f.ask(selected); // A foreground request must establish the checkpoint even after a warm draft.
  f.write('index.html', original);
  f.write('booking.html', form('reserve', 'First confirmed booking'));
  const second = await f.desk.select({ selection: selected, scope: 'direct' });
  assert.deepEqual(new Set(second.ledger.map((r) => r.file)), new Set(['booking.html', 'help.ts']));
  assert.match(second.content, /First confirmed booking/);
  assert.doesNotMatch(second.content, /Reserve now/);
  f.move('booking.html', 'operations.html');
  f.write('operations.html', '<!-- reorganized -->\n' + form('hold-suite', 'Reserve this suite'));
  const q = await f.ask(selected, { scope: 'related', task: 'Explain the selected booking control' });
  assert.deepEqual(q.continuity.items[0].current, {
    file: 'operations.html',
    line: 4,
    column: 1,
    hash: q.ledger.find((r) => r.file === 'operations.html').hash,
  });
  assert.match(q.content, /Reserve this suite/);
  assert.doesNotMatch(q.content, /Reserve now|First confirmed booking/);
  assert.match(formatHandoff(q, 'Explain'), /current operations.html:4:1/);
  assert.doesNotMatch(JSON.stringify(q), /"texts":|"proofs":|"objectIds":/);
});
test('merely drafting over a temporary unique match does not decide between two later copies', async (t) => {
  const f = await fixture(t, { 'index.html': form('reserve', 'Initial') });
  const s = leaf('index.html', 3, 1);
  f.remove('index.html');
  f.write('one.html', form('reserve', 'Option one'));
  await f.ask(s, { drafting: true });
  f.write('two.html', form('reserve', 'Option two'));
  const q = await f.ask(s);
  assert.deepEqual(q.ledger, []);
  assert.deepEqual(q.continuity.items[0].options.map((o) => o.file).sort(), ['one.html', 'two.html']);
});
test('renamed implementations require reciprocal evidence and retain exact lines in their new owners', async (t) => {
  const f = await fixture(t, {
    'order.ts': func('reserve', '1'),
    'style.css': '@media print {\n.pay { border-radius: 13px; letter-spacing: .17em; color: navy; }\n}',
    'quote.py':
      'def quote(customer):\n    verify_quote_customer(customer)\n    amount = estimate_quote_amount(customer)\n    return amount + 2\n',
  });
  f.write('order.ts', 'export {};');
  f.write('booking.ts', '// new location\n' + func('confirmReservation', '7'));
  f.write(
    'style.css',
    '@media print {\n.invoice { border-radius: 13px; letter-spacing: .17em; color: teal; }\n}',
  );
  f.write(
    'quote.py',
    'def estimate(customer):\n    verify_quote_customer(customer)\n    amount = estimate_quote_amount(customer)\n    return amount + 5\n',
  );
  const q = await f.ask(
    group(leaf('order.ts', 3, 9), leaf('style.css', 2, 3), leaf('quote.py', 4, 12)),
  );
  assert.deepEqual(
    q.continuity.locations.map((o) => [o.currentFile, o.currentLine, o.currentColumn, o.renamed]),
    [
      ['booking.ts', 4, 9, true],
      ['style.css', 2, 1, true],
      ['quote.py', 1, 5, true],
    ],
  );
  assert.match(q.content, /confirmReservation/);
  assert.match(q.content, /\.invoice/);
  assert.match(q.content, /def estimate/);
});
test('shared implementation cues, repeated calls, sibling scopes and duplicate replacement owners abstain', async (t) => {
  const f = await fixture(t, { 'one.ts': func('pay', '1'), 'two.ts': func('closeBill', '2') });
  f.write('one.ts', 'export {};');
  f.write('two.ts', 'export {};');
  f.write('updated.ts', func('settle', '3'));
  let q = await f.ask(leaf('one.ts', 4, 5));
  assert.equal(q.ledger.length, 0);
  assert.equal(q.continuity.items[0].options.length, 1);
  const survivors = await fixture(t, {
    'price.ts': func('pay', '1') + '\n' + func('previewPrice', '2'),
  });
  survivors.write('price.ts', func('postInvoice', '3') + '\n' + func('previewPrice', '2'));
  q = await survivors.ask(leaf('price.ts', 4, 5));
  assert.equal(q.ledger.length, 0);
  const repeated = await fixture(t, {
    'single.ts': 'function reserve(){recordLedgerEntry();recordLedgerEntry();return 1;}',
  });
  repeated.write('single.ts', 'function other(){recordLedgerEntry();recordLedgerEntry();return 2;}');
  assert.equal((await repeated.ask(leaf('single.ts', 1, 12))).ledger.length, 0);
  const copies = await fixture(t, { 'old.ts': func('pay', '1') });
  copies.remove('old.ts');
  copies.write('left.ts', func('charge', '2'));
  copies.write('right.ts', func('settle', '3'));
  q = await copies.ask(leaf('old.ts', 4, 5));
  assert.deepEqual(q.ledger, []);
  assert.deepEqual(
    q.continuity.items[0].options.map((o) => o.file),
    ['left.ts', 'right.ts'],
  );
  const classes = await fixture(t, {
    'model.ts': 'class Retail {\n' + func('pay', '1').replace('export function ', '') + '\n}',
  });
  classes.write(
    'model.ts',
    'class Wholesale {\n' + func('settle', '2').replace('export function ', '') + '\n}',
  );
  assert.deepEqual((await classes.ask(leaf('model.ts', 4, 8))).ledger, []);
});
test('contradictory control bindings prevent a reused id from claiming an unrelated action even on the first request', async (t) => {
  const f = await fixture(t, { 'index.html': form('reserve', 'Start') });
  f.write('index.html', form('reserve', 'Archive account', 'archive-guest', 'guest-audit'));
  const selection = leaf('index.html', 3, 3);
  const missing = await f.ask(selection);
  assert.deepEqual(missing.ledger, []);
  f.write('staff.html', form('confirm', 'Book for staff'));
  const q = await f.ask(selection);
  assert.deepEqual(
    q.ledger.map((r) => r.file),
    ['staff.html'],
  );
  assert.match(q.content, /Book for staff/);
  assert.doesNotMatch(q.content, /Archive account/);
});
test('an explicit working-wording choice survives rename and path reuse while a pre-existing rejected screen cannot become its successor', async (t) => {
  const f = await fixture(t, { 'index.html': '<h1>Bookings</h1>' });
  f.write('staff.html', '<h1>Staff profile</h1>\n' + form('save', 'Save'));
  f.write('guest.html', '<h1>Guest profile</h1>\n' + form('save', 'Save'));
  const request = await f.desk.prepare({ task: 'Rename “Save” to “Keep”.' });
  const options = request.brief.wordingChoice.options;
  const pick = resolveSourceChoice(f.p, request, {
    revision: request.id,
    kind: 'wording',
    option: options.findIndex((o) => o.file === 'staff.html'),
  });
  assert.equal(pick.origin, 'wording');
  f.move('staff.html', 'operators.html');
  f.write('operators.html', '<h1>Operators</h1>\n' + form('apply-profile', 'Save operator'));
  const q = await f.ask(pick);
  assert.deepEqual(
    q.ledger.map((r) => r.file),
    ['operators.html'],
  );
  f.write(
    'staff.html',
    '<h1>Records</h1>\n' + form('save', 'Archive row', 'archive-row', 'archive-detail'),
  );
  f.move('guest.html', 'public.html');
  let edited = await f.desk.prepare({
    selection: pick,
    task: 'What does the chosen profile control do?',
  });
  assert.deepEqual(
    edited.ledger.map((r) => r.file),
    ['operators.html'],
  );
  const direct = await f.ask(pick, { task: 'Also read public.html:4 alongside my selection.' });
  assert.ok(direct.ledger.some((r) => r.file === 'public.html'));
  f.remove('operators.html');
  edited = await f.ask(pick);
  assert.deepEqual(edited.ledger, []);
  assert.equal(edited.continuity.items[0].unresolved, true);
});
test('raw selection and composed requests share the same evidence worker and project disposal releases it', async (t) => {
  const f = await fixture(t, { 'old.ts': func('confirm', '1') });
  const c = new CodingDesk({ require: () => f.p }, () => {}, f.p.snapshot.parent);
  c.briefs = f.desk;
  const s = leaf('old.ts', 3, 9);
  f.move('old.ts', 'live.ts');
  f.write('live.ts', func('confirm', '4'));
  const direct = await c.select(f.p, { selection: s, scope: 'direct' });
  assert.equal(direct.ledger[0].file, 'live.ts');
  f.write('old.ts', func('confirm', '1'));
  const composed = await f.ask(s);
  assert.equal(composed.ledger[0].file, 'live.ts');
  const q1 = f.desk.select({ selection: s }),
    q2 = f.desk.select({ selection: s }),
    q3 = f.desk.select({ selection: s });
  const jobs = await Promise.allSettled([q1, q2, q3]);
  assert.equal(jobs[2].status, 'fulfilled');
  assert.ok(jobs.slice(0, 2).some((j) => j.status === 'rejected'));
  await c.close();
  await assert.rejects(f.desk.select({ selection: s }), /closed/);
});

test('a newly named screen refreshes warm drafts, groups accessible and visible labels, and blocks ambiguous edits before creating a turn', async (t) => {
  const f = await fixture(t, { 'index.html': '<h1>Desk</h1>' });
  await f.desk.prepare({ task: 'Explain this project.', drafting: true });
  f.write(
    'staff.html',
    '<h1>Staff desk</h1>\n<button id="save" aria-label="Save"><span>Save</span></button>',
  );
  f.write('guest.html', '<h1>Guest desk</h1>\n<button class="save" aria-label="Save">Save</button>');
  f.write(
    'metadata.html',
    '<h1>Inventory</h1>\n<div id="save" data-action="save"></div>\n<button hidden>Save</button>',
  );
  const task = 'Rename the Save button to Keep changes.';
  const q = await f.desk.prepare({ task, drafting: true });
  const choices = q.brief.wordingChoice.options;
  assert.deepEqual(choices.map((o) => [o.label, o.file, o.line, o.column]).sort(), [
    ['Guest desk', 'guest.html', 2, '<button class="save" aria-label="Save">'.length + 1],
    ['Staff desk', 'staff.html', 2, '<button id="save" aria-label="Save"><span>'.length + 1],
  ]);
  assert.ok(!q.ledger.some((r) => r.file === 'metadata.html'));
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
        requestId: 'a7c35912-98e4-4a2f-8d82-7ae077c17d96',
      }),
      /choose the screen/i,
    );
    assert.equal(desk.chat.history.list(f.p, 'codex').turns.length, 0);
    const all = await f.desk.prepare({ task: 'Rename every occurrence of “Save” to “Keep changes”.' });
    assert.ok(!all.brief.wordingChoice);
    assert.deepEqual(new Set(all.ledger.map((r) => r.file)), new Set(['guest.html', 'staff.html']));
  } finally {
    await desk.close();
  }
});
test('a second verified physical move can rename its control while the original path is restored in the same edit', async (t) => {
  const old = form('reserve', 'Book a room');
  const f = await fixture(t, { 'index.html': old });
  const s = leaf('index.html', 3, 1);
  f.write('index.html', '<h1>Daily overview</h1>');
  f.write('rooms.html', form('reserve', 'Confirm room'));
  assert.equal((await f.ask(s)).ledger[0].file, 'rooms.html');
  f.move('rooms.html', 'arrivals.html');
  f.write('arrivals.html', '<!-- restructured -->\n' + form('assign', 'Record arrival'));
  f.write('index.html', old);
  const q = await f.ask(s);
  assert.deepEqual(
    q.ledger.map((r) => r.file),
    ['arrivals.html'],
  );
  assert.deepEqual(q.continuity.locations[0].via, { file: 'rooms.html', line: 3, column: 1 });
  assert.match(q.content, /Record arrival/);
  assert.doesNotMatch(q.content, /Book a room/);
});

test('evicting long-running selection history cannot silently reassign an old request to restored source', async (t) => {
  const inputs = {};
  const make = (n) =>
    '<button id="p' +
    n +
    '" data-action="assign-' +
    n +
    '" aria-controls="dock-' +
    n +
    '">Dock ' +
    n +
    '</button>';
  for (let n = 0; n < 65; n++) inputs['old/berth-' + n + '.html'] = make(n);
  const f = await fixture(t, inputs);
  for (let n = 0; n < 65; n++) {
    f.remove('old/berth-' + n + '.html');
    f.write('current/berth-' + n + '.html', make(n));
  }
  const selections = Object.keys(inputs).map((file) => leaf(file, 1, 1));
  for (let first = 0; first < selections.length; first += 8) {
    const packet = await f.ask(group(...selections.slice(first, first + 8)), { budget: 32768 });
    assert.equal(packet.ledger.length, Math.min(8, selections.length - first));
  }
  f.write('old/berth-0.html', inputs['old/berth-0.html']);
  const q = await f.ask(selections[0]);
  assert.deepEqual(
    q.ledger.map((r) => r.file),
    ['current/berth-0.html'],
  );
});

test('when even a compact checkpoint is evicted, the capture can suggest a location only for confirmation', () => {
  const files = new Map([['bookings.html', { hash: 'fixed', size: 25000 }]]),
    view = { files, objectIds: new Map(), unexamined: new Set(), generation: 1 };
  const trails = new SelectionTrails(view),
    candidate = (n) => ({ file: 'bookings.html', anchor: n, column: 1 });
  const resolver = { map: (seed) => ({ seed, method: 'line' }) };
  for (let n = 1; n <= 513; n++) {
    trails.begin(view, resolver, new Map());
    trails.resolve(candidate(n));
    trails.stage(
      { id: String(n), ledger: [{ file: 'bookings.html', hash: 'fixed', anchors: [n] }] },
      { foreground: true },
    );
    trails.accept(String(n));
  }
  trails.begin(view, resolver, new Map());
  let options;
  assert.equal(
    trails.resolve(candidate(1), (o) => {
      options = o;
    }),
    null,
  );
  assert.deepEqual(options, [{ file: 'bookings.html', line: 1, column: 1, hash: 'fixed' }]);
  assert.ok(trails.resolve(candidate(2)));
  assert.ok(trails.resolve(candidate(600)));
});
