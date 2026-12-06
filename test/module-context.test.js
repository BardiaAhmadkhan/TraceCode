import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { sourceImports, ModuleContext } from '../lib/coding/module-context.js';
import { limits, snapshotProject } from '../lib/studio/snapshot.js';
import { TaskSearch } from '../lib/coding/task-search.js';
import { WorkingSources } from '../lib/coding/working-sources.js';
test('module links resolve local imports across languages and ignore commented JS imports and unrelated Go strings', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-modules-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const contents = {
    'go.mod': 'module work.invalid/flow\n\ngo 1.20',
    'cmd/main.go': 'package main\nimport "work.invalid/flow/value"\n',
    'value/unit.go': 'package value\nfunc Count() int { return 4 }',
    'ui/boot.ts': "// import {missing} from './unused';\nimport {render} from './paint';",
    'ui/paint.ts': 'export function render(){ return 2; }',
    'utils/scan.py': 'from . import shapes\n',
    'utils/shapes.py': 'def rotate(value):\n    return value',
    'include/measure.h': 'int measure();',
    'src/measure.cpp': '#include "measure.h"',
    'pkg/src/main/java/com/flow/Start.java': 'import com.flow.Box;',
    'pkg/src/main/java/com/flow/Box.java': 'package com.flow; class Box {}',
  };
  for (const [f, body] of Object.entries(contents)) {
    await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await fs.writeFile(path.join(root, f), body);
  }
  const capture = await snapshotProject(root);
  t.after(() => capture.close());
  const view = new WorkingSources(capture).refresh(),
    search = new TaskSearch(view, capture.searchBytes),
    atlas = new ModuleContext(search);
  const expected = {
    'cmd/main.go': 'value/unit.go',
    'ui/boot.ts': 'ui/paint.ts',
    'utils/scan.py': 'utils/shapes.py',
    'src/measure.cpp': 'include/measure.h',
    'pkg/src/main/java/com/flow/Start.java': 'pkg/src/main/java/com/flow/Box.java',
  };
  for (const [from, to] of Object.entries(expected))
    assert(
      atlas.neighbors(from, '').some((row) => row.file === to),
      from,
    );
  assert.equal(
    sourceImports('a.js', ["// import './not-real';", "const example='require(\\'./other\\')'"]).length,
    0,
  );
  assert.equal(
    sourceImports('a.go', ['package demo', 'var rows = []string{', '"work.invalid/flow/value"', '}'])
      .length,
    0,
  );
  search.index();
  assert(atlas.importers('ui/paint.ts', () => true).some((s) => s.file === 'ui/boot.ts'));
  assert(!atlas.importers('ui/paint.ts', () => false).length);
});
test('parallel captures preserve traversal order, stable search visibility and exact aggregate file and byte limits', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-bounded-copy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (let i = 19; i >= 0; i--)
    await fs.writeFile(path.join(root, 'sample' + String(i).padStart(2, '0') + '.txt'), '123456789');
  const full = await snapshotProject(root, { stable: true, retainValidation: true });
  t.after(() => full.close());
  assert.deepEqual([...full.files.keys()], [...full.files.keys()].sort());
  assert.equal(full.total, 180);
  assert.equal(await full.isCurrent(), true);
  await fs.writeFile(path.join(root, 'sample19.txt'), '12345678x');
  assert.equal(await full.isCurrent(), false);
  const original = { ...limits };
  try {
    limits.files = 19;
    await assert.rejects(snapshotProject(root), /snapshot limit/);
    await assert.rejects(
      snapshotProject(root, { textView: { include: () => true, maxBytes: 999 } }),
      /search file limit/,
    );
    limits.files = 20;
    limits.bytes = 179;
    await assert.rejects(snapshotProject(root), /snapshot limit/);
    await assert.rejects(
      snapshotProject(root, { textView: { include: () => true, maxBytes: 999 } }),
      /search text limit/,
    );
    limits.bytes = 180;
    const exact = await snapshotProject(root);
    try {
      assert.equal(exact.total, 180);
      assert.equal(exact.files.size, 20);
    } finally {
      await exact.close();
    }
  } finally {
    Object.assign(limits, original);
  }
});
