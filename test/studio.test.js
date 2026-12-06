import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject } from '../lib/studio/planner.js';
import { resolveNode, pythonVersion } from '../lib/studio/versions.js';
import { composePlan } from '../lib/studio/compose.js';
import { transformFile } from '../lib/studio/transform.js';
import { layoutSchema } from '../lib/studio/graph.js';
import { readLayout } from '../lib/studio/layout-reader.js';
import { Studio } from '../lib/studio/manager.js';
import { startWorkbench } from '../lib/server.js';
import ts from 'typescript';
async function folder(t, files = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-studio-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
  for (const [f, data] of Object.entries(files)) {
    const p = path.join(root, f);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, data);
  }
  return root;
}
async function plans(t, files) {
  const root = await folder(t, files),
    snap = await snapshotProject(root);
  try {
    return await planProject(snap);
  } finally {
    await snap.close();
  }
}
test('Node selection intersects full comparator alternatives, pins, aliases and compatible release evidence', () => {
  const pins = (...vs) => vs.map((v, i) => ({ file: 'pin' + i, value: v }));
  assert.equal(resolveNode(pins('^20 || ^24', '>=24.10.0'), '24.x').value, '24.12.0');
  assert.throws(() => resolveNode(pins('18.20.8'), '>=20'), /Conflicting/);
  assert.throws(() => resolveNode(pins('>20 <21', '>=22')), /common release/);
  assert.equal(resolveNode(pins('lts/*'), '>=22').needsCatalog, true);
  assert.throws(() => resolveNode(pins('lts/*', 'lts/3')), /Unsupported/);
  assert.equal(resolveNode(pins('>=27 <28')).value, null);
  assert.equal(pythonVersion('3.12', '>=3.12.5,<3.13').value, '3.12.12');
  assert.throws(() => pythonVersion('3.11.1', '>=3.12'), /satisfies/);
});
test('nested workspace inherits the correct install root, lock, toolchain and pinned package manager', async (t) => {
  const targets = await plans(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['apps/*'],
      packageManager: 'npm@11.6.2',
    }),
    '.nvmrc': '24.12.0',
    'package-lock.json': '{}',
    'apps/web/package.json': JSON.stringify({
      name: 'nested',
      scripts: { dev: 'vite' },
      dependencies: { vite: '8.3.8' },
    }),
    'apps/web/index.html': '<button>Go</button>',
  });
  const app = targets.find((t) => t.dir === 'apps/web');
  assert.equal(app.installDir, '');
  assert.equal(app.runtime.value, '24.12.0');
  assert.ok(app.install.some((a) => a.includes('ci')));
  assert.equal(app.requirements.at(-1).file, 'package-lock.json');
});
test('unsupported or conflicting project declarations produce actionable targets instead of invented commands', async (t) => {
  const targets = await plans(t, {
    'package.json': '{"scripts":{"start":"node app.js"},"engines":{"node":">=24"}}',
    '.nvmrc': '18.20.8',
    'bad/global.json': '{',
    'bad/api.csproj': '<Project/>',
    'go/go.mod': 'module probe\ngo 1.23.0',
    'go/cmd/ship/main.go': 'package main\nfunc main(){}',
    'unknown/ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 2022.3.1f1',
  });
  assert.match(targets.find((x) => x.kind.startsWith('JavaScript')).blocked, /Conflicting/);
  assert.match(targets.find((x) => x.kind === '.NET').blocked, /Invalid SDK/);
  assert.ok(targets.find((x) => x.kind === 'Go').build[0].includes('./cmd/ship'));
  assert.ok(targets.find((x) => x.kind === 'Unity project').blocked);
  const py = await plans(t, {
    'main.py': 'print(3)',
    'pyproject.toml': '[project]\nname="p"\nversion="1.0.0"',
    'uv.lock': 'version=1',
  });
  assert.ok(py[0].install.some((s) => s.includes('--locked')));
  assert.equal(py[0].run[0], './.venv/bin/python');
});
test('snapshot contains original source bytes, skips local credentials and dependencies, and takes a consistent live WAL backup', async (t) => {
  const root = await folder(t, {
    'src/α.js': 'export const a=1;',
    '.env.local': 'private',
    'node_modules/p/index.js': 'ignored',
  });
  const db = new DatabaseSync(path.join(root, 'catalog'));
  try {
    db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sample(id INTEGER PRIMARY KEY);INSERT INTO sample VALUES(17);',
    );
    const snap = await snapshotProject(root);
    try {
      assert.deepEqual([...snap.files.keys()].sort(), ['catalog', 'src/α.js']);
      assert.equal((await planProject(snap))[0].database, 'catalog');
      const copy = new DatabaseSync(path.join(snap.root, 'catalog'), { readOnly: true });
      try {
        assert.equal(copy.prepare('SELECT id FROM sample').get().id, 17);
      } finally {
        copy.close();
      }
      await writeFile(path.join(root, 'src/α.js'), 'changed');
      assert.equal(await readFile(path.join(snap.root, 'src/α.js'), 'utf8'), 'export const a=1;');
    } finally {
      await snap.close();
    }
  } finally {
    db.close();
  }
});
test('Compose resolves dependency order, rejects unsupported host resources and rejects cycles', () => {
  const files = new Map([['frontend/Dockerfile', {}]]);
  const p = composePlan(
    'services:\n  web:\n    build: ./frontend\n    depends_on: [api]\n    ports: ["8000:8080"]\n  api:\n    image: node:24\n',
    '',
    files,
  );
  assert.equal(p.primary, 'web');
  assert.equal(p.port, 8080);
  assert.deepEqual(p.serviceNames, ['api', 'web']);
  assert.throws(
    () =>
      composePlan('services:\n  app:\n    image: node:24\n    volumes: ["/outside:/app"]', '', files),
    /host mount/,
  );
  assert.throws(
    () =>
      composePlan(
        'services:\n  a: {image: "node:24", depends_on: [b]}\n  b: {image: "node:24", depends_on: [a]}',
        '',
        files,
      ),
    /cycle/,
  );
});
test('a native project keeps authored Library sources, while Unity and Rust skip their generated artifacts', async (t) => {
  const root = await folder(t, {
    'Library/price.cpp': 'int price(){return 2;}',
    'unity/Assets/main.cs': '',
    'unity/ProjectSettings/ProjectVersion.txt': '2022',
    'unity/Library/import.bin': 'cache',
    'rust/Cargo.toml': '[package]',
    'rust/target/debug/stale': 'cache',
    'venv/pyvenv.cfg': 'home = python',
  });
  const snap = await snapshotProject(root);
  try {
    assert.ok(snap.files.has('Library/price.cpp'));
    assert.ok(snap.files.has('unity/Assets/main.cs'));
    for (const excluded of ['unity/Library/import.bin', 'rust/target/debug/stale', 'venv/pyvenv.cfg'])
      assert.equal(snap.files.has(excluded), false);
  } finally {
    await snap.close();
  }
});
test('source transforms preserve arrow returns, directive prologues, strict TypeScript and authored component locations', () => {
  const source =
    'export const a=async () => fetch("/a");\nexport function f(){"use strict";return 1;}\nexport const View=()=> <button data-tracecode-line="91">Ok</button>;';
  const file = transformFile(source, 'component.tsx', 'a'.repeat(64));
  assert.equal((file.match(/data-tracecode-line=/g) || []).length, 1);
  assert.match(file, /data-tracecode-line="91"/);
  const output = ts.transpileModule(file, {
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  assert.deepEqual(
    output.diagnostics.map((d) => d.code),
    [],
  );
  assert.match(file, /"use strict";;/);
  assert.match(file, /bindFetch/);
  const html = transformFile(
    '<button onclick="return false">Go</button>',
    'index.html',
    'b'.repeat(64),
  );
  assert.match(html, /data-tracecode-file="index.html"/);
  assert.match(html, /tracecode.studio.inline/);
});
test('cyclic and composite foreign keys remain distinct and large maps keep the selected relation', async () => {
  const tables = Array.from({ length: 130 }, (_, i) => ({ id: 't' + i }));
  const edges = tables.slice(1).map((t) => ({ from: t.id, to: 't0' }));
  edges.push({ from: 't0', to: 't2' });
  assert.ok(layoutSchema(tables, edges).find((n) => n.id === 't2').cycle);
  const graph = await readLayout({ tables, edges }, 't129', new AbortController().signal);
  assert.ok(graph.partial);
  assert.ok(graph.nodes.some((n) => n.id === 't129'));
  assert.ok(graph.routes.every((r) => r.sections.every((s) => s.length >= 2)));
  assert.equal(graph.hiddenTables + graph.nodes.length, 130);
});
test('schema navigation reads composite primary keys, updates committed rows and leaves the selected folder untouched', async (t) => {
  const root = await folder(t, {
      'schema.sql':
        'CREATE TABLE parent(a,b,PRIMARY KEY(a,b));CREATE TABLE child(x,y,FOREIGN KEY(x,y) REFERENCES parent);INSERT INTO parent VALUES(1,2);INSERT INTO child VALUES(1,2);',
    }),
    s = new Studio('http://127.0.0.1:4321');
  try {
    await s.open(root);
    const r = s.current.run;
    await r.job;
    assert.equal(r.status, 'running', r.error);
    assert.deepEqual(r.schema.edges[0].columns, [
      ['x', 'a'],
      ['y', 'b'],
    ]);
    const rows = await r.db.request('rows', { table: 'child', offset: 0 });
    assert.deepEqual(rows.rows, [[1, 2]]);
    await assert.rejects(r.db.request('rows', { table: 'missing' }), /Invalid/);
    assert.equal((await s.source(s.current.id, 'schema.sql')).total, 1);
    const old = s.current.id;
    await s.open(root);
    await assert.rejects(s.stop(old), /changed/);
    await s.current.run.job;
  } finally {
    await s.close();
  }
});
test('project archives reopen with original trace identities and withhold excerpts after source changes', async (t) => {
  const root = await folder(t, { 'index.html': '<button>Open</button>' }),
    history = await folder(t);
  const s = new Studio('http://127.0.0.1:4321', { historyDir: history });
  const tid = '1'.repeat(32),
    sid = '2'.repeat(16),
    value = (key, v) => ({ key, value: { stringValue: v } });
  try {
    await s.open(root);
    await s.current.run.job;
    const sha = createHash('sha256').update('<button>Open</button>').digest('hex');
    s.current.run.telemetry({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: tid,
                  spanId: sid,
                  name: 'Click button',
                  kind: 1,
                  startTimeUnixNano: '1',
                  endTimeUnixNano: '1',
                  attributes: [
                    value('code.file.path', 'index.html'),
                    value('code.line.number', '1'),
                    value('tracecode.source.sha256', sha),
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    assert.equal(s.evidence(s.current.id, tid, sid).excerpt.state, 'runtime-hash');
    await writeFile(path.join(root, 'index.html'), '<p>Changed</p>');
    await s.open(root);
    await s.current.run.job;
    assert.equal(s.trace(s.current.id, tid).spans[0].spanId, sid);
    assert.equal(s.evidence(s.current.id, tid, sid).excerpt.state, 'changed-since-capture');
  } finally {
    await s.close();
  }
});
test('management mutations require a local same-origin action, and a directory cannot replace a newer project by stale id', async (t) => {
  const root = await folder(t, { 'index.html': '<button>Inspect</button>' });
  const app = await startWorkbench({ root, db: ':memory:', port: 0, studioHome: true });
  try {
    const uri = app.origin + '/studio-api/open';
    for (const headers of [
      {},
      { origin: 'null', 'x-tracecode-studio': '1' },
      { origin: 'http://another.localhost', 'x-tracecode-studio': '1' },
    ]) {
      assert.equal(
        (
          await fetch(uri, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({ path: root }),
          })
        ).status,
        403,
      );
    }
    const opened = await app.openProject(root);
    assert.equal(opened.project.files, 1);
    const wrong = await fetch(app.origin + '/studio-api/source?project=old&file=index.html');
    assert.equal(wrong.status, 409);
    assert.equal((await fetch(app.origin + '/studio')).status, 200);
  } finally {
    await app.close();
  }
});
