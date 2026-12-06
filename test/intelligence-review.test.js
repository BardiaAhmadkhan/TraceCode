import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Studio } from '../lib/studio/manager.js';
import { planProject, preferredTargets } from '../lib/studio/planner.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { TaskSearch } from '../lib/coding/task-search.js';
import { pythonDeclarations } from '../lib/coding/python-symbols.js';
import { launchChoice, projectKey } from '../lib/studio/project-library.js';
import { WorkflowRecorder } from '../lib/studio/workflow.js';
import { WorkflowArchive } from '../lib/studio/workflow-archive.js';
import { waitForWeb } from '../lib/studio/web-readiness.js';
import { apiCatalog } from '../lib/studio/api-catalog.js';
async function fixture(t, files) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tracecode-review-test-')),
    root = path.join(temp, 'working'),
    state = path.join(temp, 'state');
  const clean = [];
  t.after(async () => {
    try {
      for (const fn of clean.reverse()) await fn();
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  for (const [file, body] of Object.entries(files)) {
    const n = path.join(root, file);
    await mkdir(path.dirname(n), { recursive: true });
    await writeFile(n, body);
  }
  const snapshot = await snapshotProject(root);
  clean.push(() => snapshot.close());
  return { root, state, snapshot, clean };
}
test('a tooling manifest yields to its site and a library export yields to its workspace app', async (t) => {
  const a = await fixture(t, {
      'index.html': '<title>Tool</title>',
      'package.json': '{"scripts":{"lint":"eslint ."}}',
    }),
    ta = await planProject(a.snapshot);
  assert.deepEqual(
    preferredTargets(ta).map((t) => t.entry),
    ['index.html'],
  );
  const b = await fixture(t, {
    'apps/catalog/package.json': '{"scripts":{"start":"node serve.js"}}',
    'apps/catalog/serve.js': "require('node:http').createServer((q,r)=>r.end('ok')).listen(3000);",
    'packages/core/package.json': '{"main":"index.js"}',
    'packages/core/index.js': "export function starter(){console.log('not launched')}",
  });
  assert.deepEqual(
    preferredTargets(await planProject(b.snapshot)).map((t) => t.entry),
    ['apps/catalog/package.json'],
  );
  const c = await fixture(t, {
    'package.json': '{"dependencies":{"vite":"8.3.8"}}',
    'index.html': '<title>Vite app</title>',
  });
  assert.match(preferredTargets(await planProject(c.snapshot))[0].run.join(' '), /createServer/);
});
test('passage retrieval, explicit lines, basename ambiguity and narrower requests', async (t) => {
  const f = await fixture(t, {
    'settings.ts': 'export const rootSetting=0;',
    'admin/settings.ts': 'export const tax=4;',
    'ui/settings.ts': 'export const label=3;',
    ...Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [
        'noise/module' + i + '.ts',
        'export const note="existing receipt";',
      ]),
    ),
    'src/large.ts':
      '// existing material and several unrelated descriptions\n'.repeat(5300) +
      'export const receiptExpiryPolicy = 42;\n',
  });
  const s = new TaskSearch(f.snapshot);
  const find = (q, scope = false) => s.find(q, 'general', new Set(), new Set(), scope);
  assert.deepEqual(
    find('Change admin/settings.ts').map((r) => r.file),
    ['admin/settings.ts'],
  );
  assert.deepEqual(
    find('Change ./settings.ts').map((r) => r.file),
    ['settings.ts'],
  );
  assert.ok(find('Explain settings.ts').every((r) => r.reason === 'Possible basename match'));
  assert.match(s.notes.join(' '), /Several files/);
  assert.deepEqual(
    find('Fix src/large.ts:1 and src/large.ts:5301:14', true).map((r) => [r.anchor, r.column]),
    [
      [1, undefined],
      [5301, 14],
    ],
  );
  assert.equal(find('Where is receiptExpiryPolicy?')[0].anchor, 5301);
  assert.equal(s.coverage().contents, 404);
  assert.deepEqual(find('src/large.ts:8000'), []);
  assert.match(s.notes.join(' '), /outside/);
  const b = new ProjectBriefs({ snapshot: f.snapshot, id: 'p', targets: [] });
  f.clean.push(() => b.close());
  const packet = await b.prepare({
    task: 'Change only this file and admin/settings.ts. Do not touch ui/settings.ts.',
    scope: 'direct',
    selection: { kind: 'source', file: 'settings.ts', line: 1 },
    budget: 4096,
  });
  assert.deepEqual(
    new Set(packet.ledger.map((r) => r.file)),
    new Set(['settings.ts', 'admin/settings.ts']),
  );
});
test('Python ranges resolve a relative import alias and abstain when the name is shadowed', async (t) => {
  const files = {
    'pkg/__init__.py': '',
    'pkg/service.py': 'from .storage import reserve as hold\n\ndef clicked():\n    return hold()\n',
    'pkg/storage.py': 'def reserve():\n    return 42\n',
    'other/storage.py': 'def reserve(): return 5\n',
  };
  const f = await fixture(t, files),
    seed = { file: 'pkg/service.py', anchor: 3, reason: 'Observed handler' };
  const ext = () => pythonDeclarations(f.snapshot, [seed], () => {}, true);
  assert.ok(ext().some((r) => r.file === 'pkg/storage.py' && r.first === 1 && r.last === 2));
  assert.ok(!ext().some((r) => r.file === 'other/storage.py'));
  const g = await fixture(t, {
    ...files,
    'pkg/service.py': 'from .storage import reserve as hold\n\ndef clicked(hold):\n    return hold()\n',
  });
  assert.ok(
    !pythonDeclarations(g.snapshot, [seed], () => {}, true).some((r) => r.file === 'pkg/storage.py'),
  );
  await writeFile(path.join(f.root, 'pkg/storage.py'), 'def reserve(): return 8\n');
  assert.ok(!ext().some((r) => r.file === 'pkg/storage.py'));
});
test('retry receipts remain valid across archives and report expired steps without attributing another trace', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const r = new WorkflowRecorder();
    r.archive = new WorkflowArchive(db);
    const id = r.begin().id;
    assert.equal(r.begin(id).id, id);
    const traceId = 'f'.repeat(32);
    r.observe({
      traceId,
      name: 'Click Reserve',
      startTimeUnixNano: '123',
      attributes: [
        ['tracecode.layer', 'ui'],
        ['tracecode.workflow.id', id],
      ].map(([key, value]) => ({ key, value: { stringValue: value } })),
    });
    const finished = r.end(id),
      other = new WorkflowRecorder();
    other.archive = new WorkflowArchive(db);
    assert.deepEqual(other.end(id).selection, finished.selection);
    const active = other.begin();
    assert.deepEqual(other.end(id).selection, finished.selection);
    assert.equal(other.state().id, active.id);
    const missing = WorkflowRecorder.review(other.archive.get(id), () => ({ spans: [] }));
    assert.equal(missing.steps[0].available, false);
    assert.deepEqual(missing.selection.traceIds, []);
    assert.ok(missing.incomplete);
    other.archive.forget(id);
    assert.equal(other.archive.list().length, 0);
  } finally {
    db.close();
  }
});
test('recent projects and a version comparison preserve the selected app and notice when it disappears', async (t) => {
  const f = await fixture(t, {
    'one/index.html': '<title>one</title>',
    'two/index.html': '<title>two</title>',
  });
  const st = new Studio('http://127.0.0.1:4123', { historyDir: f.state });
  f.clean.push(() => st.close());
  await st.open(f.root);
  const second = st.current.targets.find((r) => r.entry === 'two/index.html');
  assert.equal(st.current.run, null);
  assert.equal(st.state().project.needsChoice, true);
  await st.launch(st.current.id, second.id);
  await st.current.run.job;
  const choice = launchChoice(st.current.run);
  assert.equal(st.library.get(projectKey(st.current.snapshot.origin)).choice.id, second.id);
  await st.open(f.root);
  assert.equal(st.current.run, null);
  assert.equal(st.state().project.lastChoice, second.id);
  await st.launch(st.current.id, second.id);
  await st.current.run.job;
  assert.equal(st.current.run.target.id, second.id);
  const versions = new ProjectVersions({ snapshot: f.snapshot }, f.state, st.origin);
  f.clean.push(() => versions.close());
  await versions.work('begin', {
    id: 'two-edits',
    task: 'Edit the second site',
    provider: 'codex',
    targetChoice: choice,
  });
  await writeFile(path.join(f.root, 'two/index.html'), '<title>revised</title>');
  const after = await versions.work('finish', { id: 'two-edits', phase: 'reported' });
  const stored = await versions.work('request', { id: 'two-edits' });
  assert.deepEqual(stored.targetChoice, choice);
  const cmp = await versions.startPair(after.base, after.outcome, stored.targetChoice);
  assert.equal(cmp.sides.left.target, second.id);
  assert.equal(cmp.sides.right.target, second.id);
  await rm(path.join(f.root, 'two/index.html'));
  const next = await versions.work('checkpoint');
  const change = await versions.startPair(after.base, next.head, choice);
  assert.equal(change.sides.left.target, second.id);
  assert.equal(change.sides.right.status, 'choose-target');
  assert.match(change.sides.right.notice, /previously selected/);
  await st.open(f.root);
  assert.equal(st.current.run.target.entry, 'one/index.html');
  await st.current.run.job;
  assert.match(st.current.launchNotice, /unavailable/);
  st.library.forget(projectKey(st.current.snapshot.origin));
  assert.deepEqual(st.library.list(), []);
});
test('HTTP readiness checks responses, permits authenticated entry and cancels stalled probes', async () => {
  const verbs = [],
    codes = [503, 405, 200];
  const healthy = await waitForWeb({
    request: async (m) => {
      verbs.push(m);
      return { status: codes.shift() };
    },
    signal: new AbortController().signal,
    interval: 1,
  });
  assert.deepEqual(verbs, ['HEAD', 'HEAD', 'GET']);
  assert.deepEqual(healthy, { status: 200, method: 'GET' });
  assert.equal(
    (await waitForWeb({ request: async () => ({ status: 401 }), signal: new AbortController().signal }))
      .status,
    401,
  );
  await assert.rejects(
    waitForWeb({
      request: async () => ({ status: 503 }),
      signal: new AbortController().signal,
      description: 'App unavailable.',
      timeout: 25,
      interval: 2,
    }),
    /HTTP 503/,
  );
  const c = new AbortController();
  setTimeout(() => c.abort(Error('closing workspace')), 5);
  await assert.rejects(
    waitForWeb({
      request: () => new Promise(() => {}),
      signal: c.signal,
      description: 'App unavailable.',
    }),
    /closing workspace/,
  );
  const resp = {
    status: 200,
    body: Buffer.from(
      JSON.stringify({
        adapter: 'tracecode-fastapi/1',
        routes: [
          { path: '/orders', methods: ['POST'], source: { file: 'src.py', line: 1, hash: 'old' } },
        ],
      }),
    ),
  };
  assert.equal(
    apiCatalog(resp, { files: new Map([['src.py', { hash: 'new' }]]) }).routes[0].source,
    undefined,
  );
});

import http from 'node:http';
import { startPreview } from '../lib/studio/preview.js';
test('a retiring Flutter preview serves its closing page before releasing the sandbox', async () => {
  const preview = await startPreview({ target: { legacyFlet: true } }, 'http://127.0.0.1:4133');
  const origin = new URL(preview.origin),
    options = { host: '127.0.0.1', port: origin.port, headers: { host: origin.host } };
  const stream = await new Promise((resolve, reject) =>
    http.get({ ...options, path: '/.tracecode/view-lifetime' }, resolve).on('error', reject),
  );
  try {
    let buffer = '';
    const closing = new Promise((resolve) =>
      stream.on('data', (data) => {
        buffer += data;
        const match = /event: retiring\ndata: ([a-f0-9]{24})/.exec(buffer);
        if (match) resolve(match[1]);
      }),
    );
    let finished = false;
    const stop = preview.retire().then(() => {
      finished = true;
    });
    const key = await closing;
    assert.equal(finished, false);
    const page = await new Promise((resolve, reject) =>
      http.get({ ...options, path: '/.tracecode/closed?view=' + key }, resolve).on('error', reject),
    );
    let html = '';
    for await (const chunk of page) html += chunk;
    assert.match(html, /Preview closed/);
    await stop;
    assert.ok(finished);
  } finally {
    stream.destroy();
    await preview.close();
  }
});
