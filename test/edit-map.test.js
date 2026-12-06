import test from 'node:test';
import assert from 'node:assert/strict';
import { structuredPatch } from 'diff';
import { editMap } from '../lib/coding/edit-map.js';

test('edit locations preserve exact changed line runs and whole-file coordinates', () => {
  const before = Array.from({ length: 30 }, (_, i) => 'row ' + (i + 1)),
    after = [...before];
  for (const i of [1, 4, 23]) after[i] += ' changed';
  const old = before.join('\r\n') + '\r\n',
    next = after.join('\n') + '\n';
  // Compare like line endings, then verify the same map for both newline conventions.
  for (const [a, b] of [
    [old, next.replaceAll('\n', '\r\n')],
    [before.join('\n'), after.join('\n')],
  ]) {
    const patch = structuredPatch('a', 'b', a, b, '', '', { context: 3 });
    const map = editMap(
      a,
      b,
      patch,
      patch.hunks.map((h) => h.lines.length),
    );
    assert.deepEqual([map.before, map.after, map.total], [30, 30, 2]);
    assert.deepEqual(map.sections[0].before, {
      first: 2,
      last: 5,
      count: 2,
      runs: [
        [2, 2],
        [5, 5],
      ],
    });
    assert.deepEqual(map.sections[1].after.runs, [[24, 24]]);
    assert.deepEqual(
      map.sections.map((s) => s.index),
      [0, 1],
    );
  }
});

test('unshown edits, insertion anchors and source context stay out of the location bands', () => {
  const patch = {
    hunks: [
      { oldStart: 1, newStart: 1, lines: ['+head', ' a'] },
      { oldStart: 5, newStart: 6, lines: [' c', '-gone', '\\ No newline at end of file'] },
      { oldStart: 10, newStart: 10, lines: [' z', '-tail', '+end'] },
    ],
  };
  const source = 'a\n'.repeat(10);
  const map = editMap(source, source, patch, [2, 2, 1]);
  assert.equal(map.total, 3);
  assert.equal(map.sections.length, 2);
  assert.equal(map.sections[0].before, null);
  assert.deepEqual(map.sections[0].after.runs, [[1, 1]]);
  assert.equal(map.sections[1].after, null);
  assert.deepEqual(map.sections[1].before.runs, [[6, 6]]);
  assert.equal(editMap('', 'a\n', patch, [1]), null);
});
