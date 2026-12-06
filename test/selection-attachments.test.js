import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachmentKey,
  membershipKey,
  attachmentGroups,
  confirmPreviewSelection,
  draftLabel,
  normalizeBatches,
} from '../lib/coding/selection-attachments.js';
const control = (key, run = 'r') => ({
  selection: { kind: 'source', file: 'common.ts', line: 7 },
  run,
  elementKey: key,
  label: 'Control ' + key,
});

const workflow = (id) => ({
  selection: { kind: 'workflow', id, traceIds: ['trace-' + id] },
  label: id,
});
const group = (original, proposed, current = original) =>
  normalizeBatches(confirmPreviewSelection(original, proposed, current));
test('remeasuring a retained instance updates that receipt without changing its group or displacing a concurrent edit', () => {
  const [a, b] = group([], [{ ...control('a'), pickId: 'old' }, control('b')]);
  const again = { ...control('a'), pickId: 'new' };
  const refreshed = group([a, b], [b, again]);
  assert.equal(refreshed[0].pickId, 'new');
  assert.equal(refreshed[0].batch, b.batch);
  const concurrent = { ...a, pickId: 'newer' };
  assert.equal(group([a, b], [b, again], [concurrent, b])[0].pickId, 'newer');
});

test('preview visits preserve independent workflows and distinguish different instances of one component', () => {
  const workflows = [workflow('first'), workflow('second')],
    three = ['a', 'b', 'c'].map((k) => control(k));
  const mixed = group([], [...three, three[0]], workflows);
  const final = group([], [control('d')], mixed);
  assert.equal(final.length, 6);
  assert.deepEqual(
    attachmentGroups(final).map((g) => [g.kind, g.indexes]),
    [
      ['workflow', [0]],
      ['workflow', [1]],
      ['group', [2, 3, 4]],
      ['item', [5]],
    ],
  );
  assert.equal(draftLabel(final), '2 workflows · 1 group · 1 item');
  assert.notEqual(attachmentKey(control('a', 'new-run')), attachmentKey(three[0]));
  assert.equal(
    attachmentKey(workflow('first')),
    attachmentKey({ ...workflow('first'), label: 'Updated label' }),
  );
  const skim = group(final.slice(2, 5), [final[4]], final);
  assert.deepEqual(
    attachmentGroups(skim).map((g) => g.kind),
    ['workflow', 'workflow', 'group', 'item'],
  );
  assert.equal(skim[2].batch, final[2].batch);
});
test('a picker commit preserves unrelated additions and respects removals made during the visit', () => {
  const a = control('a'),
    b = control('b'),
    c = control('c'),
    w = workflow('other');
  const grouped = group([], [a, b]);
  const accepted = group(grouped, [grouped[0], c], [grouped[1], w]);
  assert.deepEqual(accepted, [{ ...c, batch: grouped[0].batch }, w]);
  assert.deepEqual(group(grouped, [], [...grouped, w]), [w]);
  assert.deepEqual(group(grouped, [a, c], [w]), [w]);
  const next = group([], [c, control('d')], grouped);
  assert.notEqual(next[0].batch, next[2].batch);
  assert.equal(draftLabel(next), '2 groups');
});
test('independent overlapping batches keep their membership and stable position through partial and whole removals', () => {
  const a = control('a'),
    b = control('b'),
    c = control('c');
  const first = group([], [a, b]),
    all = group([], [b, c], first),
    withSolo = group([], [b], all);
  assert.equal(withSolo.length, 5);
  assert.equal(new Set(withSolo.map(membershipKey)).size, 5);
  assert.deepEqual(group([], [b], withSolo), withSolo);
  const changed = group(all.slice(2), [c], withSolo);
  assert.deepEqual(changed.slice(0, 2), first);
  assert.equal(changed[2].batch, all[2].batch);
  assert.deepEqual(group(first, [], changed), changed.slice(2));
  let many = [];
  for (let n = 0; n < 300; n++) many = group([], [a, control(String(n))], many);
  assert.equal(attachmentGroups(many).length, 300);
  assert.equal(new Set(many.map(membershipKey)).size, 600);
});
test('Flet controls have the same identity in visual and name picking, scoped to the live view', () => {
  const selection = { kind: 'control', view: 'v1', id: '17' };
  const choice = { run: 'r', selection, elementKey: 'a' },
    visual = { ...choice, pickId: 'receipt' };
  assert.equal(
    attachmentKey(choice),
    attachmentKey({ ...visual, selection: { kind: 'interaction', traceId: 'observed' } }),
  );
  assert.equal(attachmentKey(visual), attachmentKey(choice));
  assert.notEqual(
    attachmentKey(choice),
    attachmentKey({ ...choice, elementKey: 'b', selection: { ...selection, view: 'v2' } }),
  );
  assert.deepEqual(group([choice], [choice, visual]), [visual]);
});
