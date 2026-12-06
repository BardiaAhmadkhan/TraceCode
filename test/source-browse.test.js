import assert from 'node:assert/strict';
import test from 'node:test';
import { browseCapturedPaths, findCapturedPaths } from '../lib/studio/file-search.js';
test('folder navigation counts descendants, orders direct children and exposes later pages and sources', () => {
  const rows = [
    'index.html',
    'app/controls/meter.js',
    'app/data/record.sql',
    'assets/logo.svg',
    'notes.txt',
    ...Array.from({ length: 225 }, (_, i) => 'notes/page' + (i + 1) + '.md'),
  ];
  const files = new Map(rows.map((f) => [f, {}]));
  const root = browseCapturedPaths(files, { entry: 'index.html' });
  assert.equal(root.preferred, 'index.html');
  assert.deepEqual(root.entries, [
    { path: 'app', count: 2 },
    { path: 'assets', count: 1 },
    { path: 'notes', count: 225 },
    { path: 'index.html' },
    { path: 'notes.txt' },
  ]);
  assert.deepEqual(browseCapturedPaths(files, { directory: 'app' }).entries, [
    { path: 'app/controls', count: 1 },
    { path: 'app/data', count: 1 },
  ]);
  const reports = [0, 100, 200].map((offset) =>
    browseCapturedPaths(files, { directory: 'notes', offset }),
  );
  assert.equal(new Set(reports.flatMap((p) => p.entries.map((e) => e.path))).size, 225);
  assert.equal(reports[0].entries[1].path, 'notes/page2.md');
  const reveal = browseCapturedPaths(files, { directory: 'notes', reveal: 'notes/page220.md' });
  assert.equal(reveal.offset, 200);
  assert.equal(reveal.total, 225);
  assert.deepEqual(browseCapturedPaths(files, { directory: '../elsewhere' }).entries, []);
  const hit = browseCapturedPaths(files, { directory: 'notes', query: 'meter app' });
  assert.deepEqual(hit.entries, [{ path: 'app/controls/meter.js' }]);
  assert.equal(findCapturedPaths(rows, 'meter app').files[0], hit.entries[0].path);
  const last = browseCapturedPaths(files, { query: '.md', offset: 200 });
  assert.equal(last.total, 225);
  assert.equal(last.entries.length, 25);
});
