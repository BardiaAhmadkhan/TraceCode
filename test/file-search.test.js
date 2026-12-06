import assert from 'node:assert/strict';
import test from 'node:test';
import { findCapturedPaths } from '../lib/studio/file-search.js';

test('a late exact file outranks earlier partial names across the whole capture', () => {
  const paths = Array.from({ length: 200 }, (_, i) => 'a/' + i + '-game.js.map');
  paths.push('src/game.js', 'game.js');
  const found = findCapturedPaths(paths, 'GAME.JS');
  assert.equal(found.total, 202);
  assert.equal(found.files.length, 12);
  assert.deepEqual(found.files.slice(0, 2), ['game.js', 'src/game.js']);
  assert.deepEqual(findCapturedPaths(paths.toReversed(), 'GAME.JS'), found);
});

test('the finder matches path fragments in any order and normalizes Windows separators', () => {
  const paths = ['src/controls/game.js', 'src/game.css', 'src/gameplay.ts'];
  assert.deepEqual(findCapturedPaths(paths, 'game.js controls').files, [paths[0]]);
  assert.deepEqual(findCapturedPaths(paths, 'src\\controls').files, [paths[0]]);
  assert.deepEqual(findCapturedPaths(paths, 'missing'), { files: [], total: 0 });
});
