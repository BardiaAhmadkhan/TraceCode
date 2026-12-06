import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  restorePlanData,
  stageRestore,
  applyWorking,
  restoreToken,
  clearRestoreStage,
} from '../lib/coding/restore-working.js';
import { instrumentFletRenderer } from '../lib/studio/flet-renderer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, rm, stat, readFile, symlink, rename } from 'node:fs/promises';
import { Studio } from '../lib/studio/manager.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject, preferredTargets } from '../lib/studio/planner.js';
import { ProjectVersions, versionDirectory, recoverWorkingTree } from '../lib/coding/versions.js';
import { buildTemplateIndex, matchTemplate } from '../lib/coding/template-index.js';
import { outputLocations } from '../lib/studio/diagnostics.js';
import { declaredSchema, sqlDialect } from '../lib/studio/sql-source.js';
import { sessionOutcome } from '../web/studio/session-outcome.js';
async function project(t, files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-parity-')),
    root = path.join(dir, 'working'),
    state = path.join(dir, 'history'),
    jobs = [];
  t.after(async () => {
    try {
      for (const f of jobs.reverse()) await f();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  for (const [name, body] of Object.entries(files)) {
    const f = path.join(root, name);
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, body);
  }
  const snapshot = await snapshotProject(root);
  jobs.push(() => snapshot.close());
  return { root, snapshot, state, jobs };
}
test('project close and project switch release independent resources even if an assistant hook fails', async (t) => {
  const a = await project(t, { 'index.html': '<button>Test</button>' }),
    b = await project(t, { 'index.html': '<title>Next</title>' });
  let fail = true;
  const studio = new Studio('http://127.0.0.1:4142', {
    desktop: {
      closing() {
        if (fail) throw Error('fixture close failure');
      },
    },
  });
  a.jobs.push(() => studio.close());
  await studio.open(a.root);
  let previous = studio.current;
  await previous.run.job;
  await assert.rejects(studio.closeProject(previous.id), /fixture close failure/);
  assert.equal(previous.run.status, 'stopped');
  await assert.rejects(stat(previous.snapshot.parent), { code: 'ENOENT' });
  await studio.open(a.root);
  previous = studio.current;
  await previous.run.job;
  await studio.open(b.root);
  await assert.rejects(stat(previous.snapshot.parent), { code: 'ENOENT' });
  assert.equal(previous.run.status, 'stopped');
  fail = false;
});
test('closing a project with an offline engine releases source and retains a small, engine-specific retry receipt', async (t) => {
  const a = await project(t, { 'entry.txt': 'private fixture' }),
    other = await project(t, { 'index.html': '<title>Active</title>' });
  const studio = new Studio('http://127.0.0.1:4142');
  a.jobs.push(() => studio.close());
  await studio.open(a.root);
  const p = studio.current;
  await p.snapshot.lease.engine({
    key: 'docker',
    program: process.execPath,
    prefix: ['-e', 'process.exit(1)', '--'],
  });
  try {
    const done = await studio.closeProject(p.id);
    assert.match(done.cleanupNotice, /retry/);
    await assert.rejects(stat(p.snapshot.root), { code: 'ENOENT' });
    assert.ok((await stat(path.join(p.snapshot.parent, 'engine-docker'))).isFile());
    assert.ok((await stat(other.snapshot.root)).isDirectory());
  } finally {
    await rm(p.snapshot.parent, { recursive: true, force: true });
  }
});
test('rendered markup uses literal evidence across template engines and abstains on duplicates', async (t) => {
  for (const [file, body] of [
    ['page.php', '<?php $x="<button id=wrong>Decoy</button>"; ?>'],
    ['page.jsp', '<% String x="<button id=wrong>Decoy</button>"; %>'],
    ['main.gohtml', '{{ if .Ready }}'],
    ['index.html', '{% if ready %}'],
    ['app.html.erb', '<% if ready %>'],
  ]) {
    const a = await project(t, {
      [file]: body + '\n<main id="shipping"><button id="reserve">Reserve</button></main>',
    });
    const map = await buildTemplateIndex(a.snapshot.root, [...a.snapshot.files]);
    assert.equal(
      matchTemplate(map, [{ tag: 'button', attrs: { id: 'reserve' }, label: 'Reserve' }]).line,
      2,
    );
    assert.equal(matchTemplate(map, [{ tag: 'button', attrs: { id: 'wrong' }, label: 'Decoy' }]), null);
  }
  const b = await project(t, {
    'one.php': '<button>Save</button>',
    'two.jsp': '<button>Save</button>',
  });
  const index = await buildTemplateIndex(b.snapshot.root, [...b.snapshot.files]);
  assert.ok(matchTemplate(index, [{ tag: 'button', attrs: {}, label: 'Save' }]).ambiguous);
});
test('source links validate diagnostics for multiple runtimes and exclude library or missing locations', async (t) => {
  const a = await project(
    t,
    Object.fromEntries(
      [
        'main.c',
        'main.cpp',
        'src/main.rs',
        'cmd/main.go',
        'public/index.php',
        'main.py',
        'app.ts',
        'app.js',
        'src/main/java/shop/Main.java',
        'Program.cs',
        'worker.rb',
      ].map((f) => [f, 'first\nsecond\nthird\n']),
    ),
  );
  const lines = [
    'main.c:2:1: error',
    'main.cpp:2:1: error',
    ' --> src/main.rs:2:4',
    '/work/cmd/main.go:2 +0x34',
    'error in /work/public/index.php on line 2',
    'File "/work/main.py", line 2, in click',
    'at run (/work/app.ts:2:1)',
    'at /work/app.js:2:1',
    'at shop.Main.main(Main.java:2)',
    'in /work/Program.cs:line 2',
    'worker.rb:2:in method',
    '/tmp/outside.cpp:2:1',
    'main.c:999:1: error',
  ];
  assert.equal(outputLocations(a.snapshot, { dir: '' }, lines.join('\n')).length, 11);
});
test('SQL dialects, quoted composite keys, source-only catalogs, and CSS rules retain their authored locations', async (t) => {
  const sql =
    'CREATE TABLE [dbo].[parent] ([a] INT NOT NULL, [b] INT, CONSTRAINT [pk] PRIMARY KEY ([a],[b]));\nCREATE TABLE [dbo].[child] ([pa] INT,[pb] INT);\nALTER TABLE [dbo].[child] ADD CONSTRAINT [fk] FOREIGN KEY([pa],[pb]) REFERENCES [dbo].[parent]([a],[b]);';
  for (const [expected, filename, sample] of [
    ['mssql', 'mssql/schema.sql', sql],
    ['oracle', 'ddl.sql', 'CREATE TABLE orders (label VARCHAR2(60))'],
    ['bigquery', 'warehouse.sql', 'CREATE TABLE demo (i INT64)'],
    ['snowflake', 'schema.sql', 'CREATE TABLE ev (created TIMESTAMP_NTZ)'],
    ['clickhouse', 'schema.sql', 'CREATE TABLE ev (i UInt32) ENGINE = MergeTree()'],
    ['duckdb', 'schema.sql', 'CREATE TABLE ev (id HUGEINT)'],
    ['postgres', 'init.sql', 'CREATE TABLE e (id BIGSERIAL)'],
    ['mysql', 'init.sql', 'CREATE TABLE e (id INT AUTO_INCREMENT)'],
    ['sqlite', 'init.sql', "-- BIGSERIAL\nCREATE TABLE e (id TEXT DEFAULT 'JSONB')"],
  ])
    assert.equal(sqlDialect([filename], [sample]), expected);
  const a = await project(t, { 'mssql/schema.sql': sql });
  const plan = preferredTargets(await planProject(a.snapshot))[0];
  assert.equal(plan.adapter, 'sql-source');
  const schema = await declaredSchema(a.snapshot, plan);
  assert.deepEqual(schema.edges[0].columns, [
    ['pa', 'a'],
    ['pb', 'b'],
  ]);
  assert.deepEqual(
    schema.tables[0].columns.map((c) => c.pk),
    [1, 2],
  );
  assert.equal(schema.tables[1].source.line, 2);
  const b = await project(t, {
    'theme.css':
      ':root { --ink: #112233; }\n@media (min-width: 30rem) { .action { color: var(--ink); } }',
  });
  const studio = new Studio('http://127.0.0.1:4132');
  b.jobs.push(() => studio.close());
  await studio.open(b.root);
  await studio.current.run.job;
  const rule = studio.current.run.styles.rules[1];
  assert.equal(rule.line, 2);
  assert.equal(rule.selector, '.action');
  assert.deepEqual(rule.context, ['@media (min-width: 30rem)']);
});
test('restoring a compared version is reversible and refuses a stale working folder', async (t) => {
  const a = await project(t, {
      'file.txt': 'one',
      'remove.txt': 'original',
      '.env': 'keep private',
      'image.png': Buffer.from([1, 0, 2]),
    }),
    versions = new ProjectVersions({ snapshot: a.snapshot }, a.state, 'http://127.0.0.1:4137');
  a.jobs.push(() => versions.close());
  const base = (await versions.list(false)).versions[0].id;
  await writeFile(path.join(a.root, 'file.txt'), 'two');
  await rm(path.join(a.root, 'remove.txt'));
  await writeFile(path.join(a.root, 'added.txt'), 'new');
  await writeFile(path.join(a.root, 'image.png'), Buffer.from([4, 0, 5]));
  let plan = await versions.work('restorePlan', { version: base });
  assert.equal(plan.count, 4);
  await writeFile(path.join(a.root, 'file.txt'), 'new external edit');
  await assert.rejects(versions.work('restoreApply', { token: plan.token }), /changed/);
  assert.equal(await readFile(path.join(a.root, 'file.txt'), 'utf8'), 'new external edit');
  plan = await versions.work('restorePlan', { version: base });
  const restored = await versions.work('restoreApply', { token: plan.token });
  assert.equal(restored.backup, plan.base);
  assert.equal(await readFile(path.join(a.root, 'file.txt'), 'utf8'), 'one');
  assert.equal(await readFile(path.join(a.root, '.env'), 'utf8'), 'keep private');
  await assert.rejects(stat(path.join(a.root, 'added.txt')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path.join(a.root, 'image.png')), Buffer.from([1, 0, 2]));
  const undo = await versions.work('restorePlan', { version: restored.backup });
  await versions.work('restoreApply', { token: undo.token });
  assert.equal(await readFile(path.join(a.root, 'file.txt'), 'utf8'), 'new external edit');
  assert.equal(await readFile(path.join(a.root, 'added.txt'), 'utf8'), 'new');
  assert.deepEqual(await readFile(path.join(a.root, 'image.png')), Buffer.from([4, 0, 5]));
});
test('ended client sessions distinguish a confirmed completion, an interrupt, a user exit and an unsaved result', () => {
  assert.equal(sessionOutcome({ exitCode: -1073741510 }).title, 'Session interrupted');
  assert.equal(
    sessionOutcome({ exitCode: 130, result: { base: 1, outcome: 2, phase: 'reported' } }).title,
    'Request finished',
  );
  assert.equal(sessionOutcome({ exitCode: 1, endedByUser: true }).title, 'Session closed');
  assert.equal(sessionOutcome({ exitCode: 7 }).title, 'Assistant stopped unexpectedly');
  assert.match(sessionOutcome({ exitCode: 0, versionError: 'busy' }).detail, /could not finish saving/);
});

test('restores file and directory transitions, and preserves excluded files on rollback', async (t) => {
  const p = await project(t, { 'branch/leaf.txt': 'child', '.env': 'saved' });
  const history = new ProjectVersions({ snapshot: p.snapshot }, p.state, 'http://127.0.0.1:4139');
  p.jobs.push(() => history.close());
  const base = (await history.list(false)).versions[0].id;
  await rm(path.join(p.root, 'branch'), { recursive: true });
  await writeFile(path.join(p.root, 'branch'), 'single');
  const back = await history.work('restorePlan', { version: base });
  await history.work('restoreApply', { token: back.token });
  assert.equal(await readFile(path.join(p.root, 'branch/leaf.txt'), 'utf8'), 'child');
  await writeFile(path.join(p.root, 'branch/.env'), 'keep');
  const guarded = await history.work('restorePlan', { version: back.base });
  await assert.rejects(history.work('restoreApply', { token: guarded.token }), /protected/);
  assert.equal(await readFile(path.join(p.root, 'branch/.env'), 'utf8'), 'keep');
  assert.equal(await readFile(path.join(p.root, 'branch/leaf.txt'), 'utf8'), 'child');
  await rm(path.join(p.root, 'branch/.env'));
  const plain = await history.work('restorePlan', { version: back.base });
  await history.work('restoreApply', { token: plain.token });
  assert.equal(await readFile(path.join(p.root, 'branch'), 'utf8'), 'single');
});
test('startup recovers an interrupted restore and retains unrelated edits', async (t) => {
  const p = await project(t, { 'current.txt': 'before', 'other.txt': 'independent' }),
    origin = p.snapshot.origin;
  const history = new ProjectVersions({ snapshot: p.snapshot }, p.state, 'http://127.0.0.1:4139');
  try {
    await history.list(false);
  } finally {
    await history.close();
  }
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const a = new Map([['current.txt', [hash('before'), 6, false, false]]]),
    b = new Map([['current.txt', [hash('after'), 5, false, false]]]);
  const job = {
    token: restoreToken(),
    base: 1,
    target: 2,
    owner: 'discarded-worker',
    pid: 0x3fffffff,
    entries: restorePlanData(origin, a, b),
  };
  stageRestore(origin, job, () => Buffer.from('after'));
  applyWorking(origin, job);
  const db = new DatabaseSync(path.join(versionDirectory(origin, p.state), 'versions.sqlite'));
  try {
    db.prepare("INSERT INTO sandbox_restore VALUES(1,?,'applying')").run(JSON.stringify(job));
  } finally {
    db.close();
  }
  await writeFile(path.join(origin, 'other.txt'), 'outside edit');
  await recoverWorkingTree(origin, p.state);
  assert.equal(await readFile(path.join(origin, 'other.txt'), 'utf8'), 'outside edit');
  assert.equal(await readFile(path.join(origin, 'current.txt'), 'utf8'), 'before');
  await assert.rejects(stat(path.join(origin, '.tracecode-edit-restore-' + job.token)), {
    code: 'ENOENT',
  });
  await recoverWorkingTree(origin, p.state);
});
test('an unowned or redirected restore staging folder cannot displace project files', async (t) => {
  const p = await project(t, { 'main.txt': 'keep' }),
    origin = p.snapshot.origin,
    hash = (s) => createHash('sha256').update(s).digest('hex');
  const job = {
    token: restoreToken(),
    owner: 'qa-owner',
    entries: restorePlanData(
      origin,
      new Map([['main.txt', [hash('keep'), 4, false, false]]]),
      new Map([['main.txt', [hash('test'), 4, false, false]]]),
    ),
  };
  const base = path.join(origin, '.tracecode-edit-restore-' + job.token),
    outside = path.join(p.state, 'external');
  await mkdir(base);
  await writeFile(path.join(base, 'keep.txt'), 'mine');
  clearRestoreStage(origin, job, true);
  assert.equal(await readFile(path.join(base, 'keep.txt'), 'utf8'), 'mine');
  await rm(base, { recursive: true });
  stageRestore(origin, job, () => Buffer.from('test'));
  await mkdir(outside, { recursive: true });
  await rename(path.join(base, 'before'), path.join(p.state, 'original-dir'));
  await symlink(outside, path.join(base, 'before'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => applyWorking(origin, job), /unexpected path/);
  assert.equal(await readFile(path.join(origin, 'main.txt'), 'utf8'), 'keep');
});
test('source SQL handles comparison predicates and nested structured types', async (t) => {
  const f = 'bigquery/schema.sql',
    p = await project(t, {
      [f]: 'CREATE TABLE stats(a INT64 CHECK(a < 4 AND a > 0), data ARRAY<STRUCT<x INT64, y STRING>>, last INT64);',
    });
  const data = await declaredSchema(p.snapshot, { scripts: [f], dialect: 'bigquery' });
  assert.deepEqual(
    data.tables[0].columns.map((c) => c.name),
    ['a', 'data', 'last'],
  );
});
test('an unknown Flutter renderer is returned byte-for-byte', () => {
  const unknown = Buffer.from('s=a1.a\\nr=s.bg("key","")');
  assert.equal(instrumentFletRenderer(unknown), unknown);
});
