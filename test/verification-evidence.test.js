import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PathSuffixes } from '../lib/coding/path-suffixes.js';
import { inputContractChanges } from '../lib/coding/input-contract.js';
import { ExecutionObservations } from '../lib/coding/execution-observations.js';
import { testRunner } from '../lib/coding/verification-programs.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs, packetNavigator } from '../lib/coding/task-briefs.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { openChatBridge } from '../lib/coding/chat-tools.js';
import { createHash } from 'node:crypto';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { Studio } from '../lib/studio/manager.js';

test('component suffix index agrees with exhaustive search under independent restrictions', () => {
  let state = 83761;
  const pick = (n) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n;
  const names = ['lid.js', 'grid.ts', 'id.js', '图.js', 'Grid.ts', 'lid.js.map', 'part one.rs'];
  const paths = Array.from(
    { length: 300 },
    (_, i) => i + '/rack-' + pick(8) + '/' + names[pick(names.length)],
  );
  const index = new PathSuffixes(paths);
  for (let round = 0; round < 1000; round++) {
    const suffix =
      round % 7 === 0
        ? 'nonexistent.py'
        : paths[pick(paths.length)]
            .split('/')
            .slice(-(1 + pick(3)))
            .join('/');
    const m = 1 + pick(9),
      limit = 1 + pick(7),
      allowed = (f) => Number(f.split('/')[0]) % m === 0;
    const expect = paths.filter((f) => allowed(f) && (f === suffix || f.endsWith('/' + suffix)));
    const actual = index.lookup(suffix, allowed, limit);
    assert.equal(actual.more, expect.length > limit);
    assert.equal(actual.matches.length, Math.min(limit, expect.length));
    assert(actual.matches.every((f) => expect.includes(f)));
    if (!actual.more) assert.deepEqual(new Set(actual.matches), new Set(expect));
  }
});

test('the broker resolves suffixes with current bytes and refuses ambiguous, missing, hidden and stale inputs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-suffix-e2e-'));
  let snapshot, briefs, ws, bridge;
  try {
    const write = async (f, v) => {
      const target = path.join(root, f);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, v);
    };
    for (let i = 0; i < 56; i++) await write('samples/p' + i + '.js', 'export const k=' + i + ';\n');
    for (const f of ['one/meter.ts', 'two/meter.ts', 'shelf/lid.ts', 'frozen/noise.ts'])
      await write(f, 'const state = 1;\nconst id = 2;\n');
    snapshot = await snapshotProject(root);
    const project = { id: 'glass', snapshot };
    briefs = new ProjectBriefs(project);
    const task = 'Update the instrument sampling behavior.';
    const packet = await briefs.prepare({ task, excluded: ['frozen/noise.ts'] });
    const navigate = packetNavigator(packet);
    assert(navigate.largeProject);
    const controller = new AbortController();
    ws = new ChatWorkspace({ project, navigate, largeProject: true, signal: controller.signal, task });
    bridge = await openChatBridge(ws, controller.signal);
    const request = async (tool, args, wire = 4) => {
      const r = await fetch(bridge.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.key, 'content-type': 'application/json' },
        body: JSON.stringify({ tool, args, wire }),
      });
      return { code: r.status, ...(await r.json()) };
    };
    const look = async (windows) => ws.invoke('project_context', { windows }, 4);
    const a = await look([
      { suffix: 'meter.ts', line: 1 },
      { suffix: 'id.ts', line: 1 },
      { suffix: 'lid.ts', line: 'const id', lines: 1 },
      { suffix: 'noise.ts', line: 1 },
    ]);
    assert.deepEqual(
      a.unresolvedPaths.map((x) => [x.window, x.status]),
      [
        [1, 'ambiguous'],
        [2, 'not_found'],
        [4, 'not_found'],
      ],
    );
    assert.deepEqual(new Set(a.unresolvedPaths[0].choices), new Set(['one/meter.ts', 'two/meter.ts']));
    assert.equal(a.sources[0].file, 'shelf/lid.ts');
    assert.match(a.sources[0].text, /const id/);
    const wire = await request('project_context', {
      windows: [{ suffix: 'shelf/lid.ts', line: 2, lines: 1 }],
    });
    assert.equal(wire.code, 200);
    assert.match(wire.wire, /shelf\/lid.ts/);
    const refused = await request('project_context', {
      windows: [{ file: 'one/meter.ts', suffix: 'two/meter.ts', line: 1 }],
    });
    assert.equal(refused.code, 400);
    assert.equal(
      (await request('project_context', { windows: [{ suffix: 'lid.ts', line: 1 }] }, 3)).code,
      400,
    );
    const writeResult = await ws.invoke('edit_lines', {
      file: 'shelf/lid.ts',
      base: a.sources[0].hash,
      edits: [{ first: 2, last: 2, lines: ['const id = 3;'] }],
    });
    assert(writeResult.saved);
    await write('other/lid.ts', 'const id = 9;\n');
    const ambiguous = await look([{ suffix: 'lid.ts', line: 1 }]);
    assert.equal(ambiguous.sources.length, 0);
    assert.equal(ambiguous.unresolvedPaths[0].status, 'ambiguous');
    const exact = await look([{ file: 'shelf/lid.ts', line: 2, lines: 1 }]);
    assert.match(exact.sources[0].text, /3/);
    ws.navigate = async (args) =>
      args.suffixes
        ? {
            resolutions: [
              { file: 'shelf/lid.ts', hash: createHash('sha256').update('different').digest('hex') },
            ],
          }
        : navigate(args);
    const stale = await look([{ suffix: 'shelf/lid.ts', line: 1 }]);
    assert.deepEqual(stale.unresolvedPaths, [{ window: 1, status: 'stale' }]);
    assert.equal(stale.sources.length, 0);
  } finally {
    await bridge?.close();
    await ws?.close();
    await briefs?.close();
    await snapshot?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('execution summaries follow preparation order across late results and never retain arguments or transcript data', () => {
  const journal = new ExecutionObservations(),
    first = journal.epoch;
  const secret = 'private control value';
  const ok = { status: 'completed', exitCode: 0, output: secret };
  assert(journal.record('command', first, ok));
  journal.changed();
  assert(journal.record('javascript', first, { status: 'failed', exitCode: 1 }));
  assert(journal.record('javascript', journal.epoch, ok));
  for (const result of [
    { status: 'declined', exitCode: 0 },
    { status: 'different_runtime' },
    { status: 'failed', exitCode: 0 },
    { status: 'completed', exitCode: 2 },
  ]) {
    assert.equal(journal.record('command', journal.epoch, result), false);
  }
  assert(!journal.record('unknown', first, ok));
  assert(!journal.record('command', 999, ok));
  assert.deepEqual(journal.older, [1, 0, 0, 1]);
  assert.deepEqual(journal.latest, [0, 0, 1, 0]);
  assert(!JSON.stringify(journal).includes(secret));
  assert.equal(journal.describe().length, 3);
});

test('excluded paths are absent from automatic ambiguity notes as well as the source ledger', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-request-exclusion-'));
  let snapshot, briefs;
  try {
    for (const dir of ['machine', 'archive', 'design']) {
      await fs.mkdir(path.join(root, dir));
      await fs.writeFile(path.join(root, dir, 'capacity.js'), 'export const capacity = 3;\n');
    }
    snapshot = await snapshotProject(root);
    briefs = new ProjectBriefs({ id: 'capacity', snapshot });
    const task = 'Update capacity.js to report available capacity.',
      excluded = ['archive/capacity.js'];
    const packet = await briefs.prepare({ task, excluded });
    assert.deepEqual(
      new Set(packet.ledger.map((r) => r.file)),
      new Set(['machine/capacity.js', 'design/capacity.js']),
    );
    assert(!formatHandoff(packet, task, 'chat').includes(excluded[0]));
  } finally {
    await briefs?.close();
    await snapshot?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('typed test options abstain on unrecognized effects and incomplete values', () => {
  for (const a of [
    ['go', 'test', './...', '-count=1'],
    ['node', '--test', '--test-concurrency', '2'],
    ['pytest', '--maxfail=3', 'tests/'],
    ['python3', '-m', 'unittest', 'discover', '-s', 'tests'],
    ['cargo', 'test', '--locked', '--offline'],
  ])
    assert(testRunner(a), a.join(' '));
  for (const a of [
    ['go', 'test', '-count=2s'],
    ['go', 'test', '-exec', 'runner'],
    ['node', '--test', '--test-concurrency'],
    ['node', '--test', '--require=helper'],
    ['pytest', '--maxfail=2;exit'],
    ['cargo', 'test', '--offline=true'],
    ['python', '-m', 'unittest', '-s', 'tests'],
    ['python', '-m', 'unittest', 'discover', '-s', '../other'],
  ])
    assert.equal(testRunner(a), null, a.join(' '));
});

test('a cleanup notification cannot replace the primary launch failure or mark it complete', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-run-state-'));
  const studio = new Studio('http://127.0.0.1:4123');
  try {
    await fs.writeFile(
      path.join(root, 'index.html'),
      '<title>Thermal survey</title><main>Survey</main>',
    );
    await studio.open(root);
    const run = studio.current.run;
    await run.job;
    assert.equal(run.status, 'running');
    run.fail(new Error('Provisional process exit'), 'process');
    assert.equal(run.error, 'Provisional process exit');
    run.fail(new Error('Primary readiness failure'));
    run.fail(new Error('Later cleanup status'), 'process');
    run.phase('completed');
    assert.equal(run.status, 'failed');
    assert.equal(run.error, 'Primary readiness failure');
  } finally {
    await studio.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('contract differences distinguish lexical owners, bindings, reads, writes and prior revisions', () => {
  for (const [file, pre, post, expected] of [
    [
      's.py',
      'class Left:\n def select(self,r):\n  return 0\n',
      'class Left:\n def select(self,r):\n  return 0\nclass Right:\n def select(self,r):\n  return r["new"]\n',
      [],
    ],
    ['s.ts', 'const first = r => 1', 'const first = r => helper(r.count)', ['count']],
    [
      's.ts',
      'function first(r){return 1}',
      'function first(r){if(active){return helper(r.visible)}}',
      ['visible'],
    ],
    [
      's.ts',
      'function first(r){return 1}',
      'function first(r){if(active){let r=local();return r.visible}return 1}',
      [],
    ],
    [
      's.ts',
      'function first(r){return 1}',
      'function first(r){function reset(){r=local()}reset();return r.visible}',
      [],
    ],
    ['s.ts', 'function first(r){return 1}', 'function first(r){return delete r.visible}', []],
    ['s.ts', 'function first(r){return 1}', 'function first(r){return r.visible++}', []],
    ['s.js', 'function f(r){return 1}', 'function f(r){var r=local;return r.count}', []],
    ['s.js', 'function f(r){return 1}', 'function f(r){for(var r of rows){}return r.count}', []],
    [
      's.js',
      'function f(r){return 1}',
      'function f(r){let {r:other} = local;return r.count}',
      ['count'],
    ],
    [
      's.py',
      'def f(row):\n return 1\n',
      'def f(row):\n class Box:\n  def reset(self):\n   nonlocal row\n   row = {}\n return row["count"]\n',
      [],
    ],
    [
      's.py',
      'def f(row):\n return 1\n',
      'def f(row):\n def reset():\n  nonlocal row\n  row=local()\n reset()\n return row["visible"]\n',
      [],
    ],
    [
      's.py',
      'def f(row):\n return 1\n',
      'def f(row):\n if ok:\n  return sample(row.get("visible"))\n',
      ['visible'],
    ],
    ['s.py', 'def f(row):\n return 1\n', 'def f(row):\n return [row["state"] for row in data]\n', []],
    [
      's.py',
      'def f(row):\n return 1\n',
      'def f(row):\n for row in rows:\n  pass\n return row["state"]\n',
      [],
    ],
  ])
    assert.deepEqual(
      inputContractChanges(file, pre, post).map((s) => s.key),
      expected,
      post,
    );
});
