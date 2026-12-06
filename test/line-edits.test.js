import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { alignLines } from '../lib/coding/line-alignment.js';
import { LineReads, TextLines } from '../lib/coding/line-edits.js';
import { digest } from '../lib/coding/files.js';
import { buildSelection } from '../lib/coding/selection.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';

const source = (text) => ({ text, hash: digest(Buffer.from(text)) });
const edit = (first, last, ...lines) => ({ first, last, lines });
const asDocument = (lines) => ({ count: lines.length, line: (i) => lines[i] });

// Independent oracle enumerates all increasing match sequences, including choices to skip a line.
function exhaustive(a, b) {
  let best = -1,
    candidates;
  const chosen = new Array(a.length).fill(-1);
  function walk(i, offset, length) {
    if (i === a.length) {
      if (length < best) return;
      if (length > best) {
        best = length;
        candidates = a.map(() => new Set());
      }
      for (let n = 0; n < a.length; n++) candidates[n].add(chosen[n]);
      return;
    }
    chosen[i] = -1;
    walk(i + 1, offset, length);
    for (let j = offset; j < b.length; j++)
      if (a[i] === b[j]) {
        chosen[i] = j;
        walk(i + 1, j + 1, length + 1);
      }
    chosen[i] = -1;
  }
  walk(0, 0, 0);
  return candidates.map((s) => (s.size === 1 ? [...s][0] : -1));
}
test('line alignment matches every forced or ambiguous identity in an exhaustive two-symbol corpus', () => {
  const strings = [[]];
  for (let len = 1; len <= 5; len++)
    for (let n = 0; n < 2 ** len; n++)
      strings.push(Array.from({ length: len }, (_, i) => (n & (1 << i) ? 'b' : 'a')));
  let checked = 0;
  for (const a of strings)
    for (const b of strings) {
      const mapping = alignLines(asDocument(a), asDocument(b)),
        expected = exhaustive(a, b);
      expected.forEach((position, i) => {
        checked++;
        if (position === -1) assert.throws(() => mapping(i), /uniquely/);
        else assert.equal(mapping(i), position);
      });
    }
  assert.equal(checked, 16254);
});

test('read evidence tracks complete UTF-16 lines, paging across large lines and splits between emoji', () => {
  const reader = new LineReads(),
    file = 'a.js',
    data = source('first\r\n' + 'x'.repeat(23999) + '🌱hello\nlast');
  const a = reader.read(file, data, { line: 2, lines: 2 });
  assert.equal(a.text, 'x'.repeat(23999));
  assert.deepEqual(a.next, { line: 2, column: 24000 });
  assert.throws(() => reader.plan(file, data.hash, [edit(2, 2, 'new')], data), /complete lines/);
  const b = reader.read(file, data, { ...a.next, lines: 1 });
  assert.equal(b.text, '🌱hello');
  assert.deepEqual(b.next, { line: 3, column: 1 });
  assert.equal(reader.plan(file, data.hash, [edit(2, 2, 'new')], data).text, 'first\r\nnew\nlast');
  assert.throws(() => reader.plan(file, data.hash, [edit(1, 1, 'no')], data), /complete lines/);
  assert.throws(() => reader.plan('b.js', data.hash, [edit(2, 2, 'no')], data), /fresh edit/);
  reader.clear();
  assert.throws(() => reader.plan(file, data.hash, [edit(2, 2, 'new')], data), /fresh edit/);
});

test('line splices preserve BOM, mixed separators, untouched bytes and explicit EOF in one transaction', () => {
  const reader = new LineReads(),
    file = 'sample',
    data = source('\uFEFFone\r\ntwo\nthree\u2028four\rfive');
  reader.read(file, data);
  const p = reader.plan(file, data.hash, [edit(4, 4, 'FOUR'), edit(2, 2, 'TWO', 'extra')], data);
  assert.equal(p.text, '\uFEFFone\r\nTWO\nextra\nthree\u2028FOUR\rfive');
  assert.equal(p.rebased, false);
  assert.throws(
    () => reader.plan(file, data.hash, [edit(2, 3, 'two'), edit(3, 4, 'three')], data),
    /overlapping/,
  );
  assert.equal(
    reader.plan(file, data.hash, [edit(6, 5, 'tail')], data).text,
    '\uFEFFone\r\ntwo\nthree\u2028four\rfive\rtail',
  );
  const withEnd = source('one\r\ntwo\r\n');
  reader.read(file, withEnd);
  assert.equal(reader.plan(file, withEnd.hash, [edit(3, 3)], withEnd).text, 'one\r\ntwo');
  assert.equal(reader.plan(file, withEnd.hash, [edit(2, 2)], withEnd).text, 'one\r\n');
  const empty = source('');
  reader.read(file, empty);
  assert.equal(reader.plan(file, empty.hash, [edit(1, 1, 'hello', '')], empty).text, 'hello\n');
});

test('only unambiguous continuous ranges rebase, including insertion boundaries and atomic multi-hunk conflicts', () => {
  const file = 'notes',
    base = source('start\nsame\nsame\nend\noutside'),
    reader = new LineReads();
  reader.read(file, base);
  assert.equal(
    reader.plan(file, base.hash, [edit(4, 4, 'END')], source('header\nstart\nsame\nsame\nend\nnew'))
      .text,
    'header\nstart\nsame\nsame\nEND\nnew',
  );
  for (const [live, changes] of [
    ['start\nsame\nend\noutside', [edit(2, 2, 'first')]],
    ['start\nsame\nadded\nsame\nend\noutside', [edit(2, 3, 'combined')]],
    ['start\nsame\nsame\nextra\nend\noutside', [edit(4, 3, 'another')]],
    ['start\nsame\nsame\nNEW END\noutside', [edit(1, 1, 'ok'), edit(4, 4, 'no')]],
  ])
    assert.throws(() => reader.plan(file, base.hash, changes, source(live)), /uniquely/);
  assert.throws(
    () => reader.plan(file, base.hash, [edit(2, 2, 'new')], source(Array(160).fill('new').join('\n'))),
    /merge limit/,
  );
});

test('selection grants exactly the inline lines, including gaps, and every mutation checks the current revision once more', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-line-'));
  let snapshot, workspace;
  const controller = new AbortController(),
    events = [],
    gate = new ConsentBook(controller.signal, (e) => events.push(e));
  t.after(async () => {
    controller.abort();
    await workspace?.close();
    await snapshot?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const file = 'policy.txt',
    target = path.join(root, file),
    base = Array.from({ length: 900 }, (_, i) => 'rule ' + i).join('\r\n');
  await writeFile(target, base);
  snapshot = await snapshotProject(root);
  const p = { id: 'lines', snapshot },
    packet = buildSelection(p, { kind: 'source', file, line: 451 }, 4096);
  const lines = new Set(
    packet.content
      .split('\n')
      .map((s) => /^(\d+) \| /.exec(s))
      .filter(Boolean)
      .map((m) => Number(m[1])),
  );
  const granted = packet.inlineRanges
    .filter((r) => r.file === file)
    .flatMap((r) => Array.from({ length: r.last - r.first + 1 }, (_, i) => r.first + i));
  assert.deepEqual(
    [...new Set(granted)].sort((a, b) => a - b),
    [...lines].sort((a, b) => a - b),
  );
  assert.ok(lines.has(451) && !lines.has(1));
  workspace = new ChatWorkspace({ project: p, signal: controller.signal, gate });
  workspace.prime(packet.inlineRanges);
  await assert.rejects(
    workspace.invoke('edit_lines', { file, base: 'selection', edits: [edit(1, 1, 'hidden')] }),
    /complete lines/,
  );
  await writeFile(target, 'new header\r\n' + base);
  const args = {
    file,
    base: 'selection',
    edits: [edit(451, 451, 'approved limit')],
    requestPermission: true,
  };
  const proposal = await workspace.invoke('edit_lines', args);
  assert.equal(await readFile(target, 'utf8'), 'new header\r\n' + base);
  await writeFile(target, 'unrelated change\r\n' + base);
  const decision = workspace.invoke('explain_action', {
    proposal: proposal.proposal,
    what: 'Update one rule.',
    why: 'You asked for this change.',
    effect: 'The selected line will change.',
  });
  gate.settle(proposal.proposal, true);
  await assert.rejects(decision, /changed after/);
  assert.equal(await readFile(target, 'utf8'), 'unrelated change\r\n' + base);
  const result = await workspace.invoke('edit_lines', { ...args, requestPermission: false });
  assert.ok(result.saved && result.rebased);
  assert.equal(
    await readFile(target, 'utf8'),
    'unrelated change\r\n' + base.replace('rule 450\r\n', 'approved limit\r\n'),
  );
  workspace.readOnly = true;
  await assert.rejects(workspace.invoke('edit_lines', args), /reading and answering/);
});

test('read bases are bounded across revisions and cannot authorize other files or unseen gaps', () => {
  const reader = new LineReads({ limit: 1024, revisions: 2 }),
    a = source('first\nhidden\nlast');
  reader.prime(
    [
      { file: 'a', hash: a.hash, first: 1, last: 1 },
      { file: 'a', hash: a.hash, first: 3, last: 3 },
    ],
    () => a,
  );
  assert.throws(() => reader.plan('a', 'selection', [edit(1, 3, 'x')], a), /complete lines/);
  assert.throws(() => reader.plan('a', 'selection', [edit(2, 1, 'x')], a), /complete lines/);
  reader.read('b', source('b'));
  reader.read('c', source('c'));
  assert.throws(() => reader.plan('a', 'selection', [edit(1, 1, 'x')], a), /fresh edit/);
  const parts = new LineReads();
  parts.read('a', a, { line: 1, lines: 1 });
  assert.equal(parts.changesUnread('a', a.hash, 'changed\nhidden\nlast'), false);
  assert.equal(parts.changesUnread('a', a.hash, 'first\nlast'), true);
  parts.read('a', a);
  assert.equal(parts.changesUnread('a', a.hash, 'first\nlast'), false);
  assert.equal(new TextLines('a\r\nb\u2029').count, 3);
});
