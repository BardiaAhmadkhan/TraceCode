import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { workspaceTar } from '../lib/studio/archive.js';
import {
  TestReportHistory,
  parseReportedTests,
  registerReportedTests,
  reportFormat,
} from '../lib/coding/test-reports.js';
import { TerminalPrivacy } from '../lib/security/terminal-text.js';
import { ModuleContext } from '../lib/coding/module-context.js';
import { ModuleReferences } from '../lib/coding/module-references.js';

const digest = (data) => createHash('sha256').update(data).digest('hex');
test('a syntax error admits only independently reparsed declarations before its complete top-level construct', () => {
  const sets = [
    [
      'js',
      'import { value } from "./sensor.js";',
      'export const damage = ( ;',
      'import { value as after } from "./sensor.js";',
      'const doc = \x60import {value} from "./sensor.js";',
    ],
    [
      'py',
      'from sensor import value',
      'def damage(:',
      'from sensor import value as after',
      'doc = """\nfrom sensor import value\n',
    ],
  ];
  for (const [ext, before, broken, after, fake] of sets) {
    const target = 'sensor.' + ext,
      source = 'client.' + ext;
    for (const [code, lines] of [
      [before + '\n' + broken + '\n' + after, [1]],
      [broken + '\n' + after, []],
      [fake, []],
    ]) {
      const files = new Map([
        [source, code],
        [target, ext === 'js' ? 'export const value=1;' : 'value=1'],
      ]);
      const docs = new Map(
        [...files].map(([file, s]) => [
          file,
          { file, meta: { size: Buffer.byteLength(s), hash: digest(s) } },
        ]),
      );
      const graph = new ModuleReferences({
        docs,
        search: { rows: (d) => files.get(d.file).split('\n') },
        resolve: ModuleContext.prototype.resolve,
      });
      const evidence = graph.find(target, false, () => true, undefined, 'scope', false);
      assert.deepEqual(
        evidence.hits.map((h) => h.line),
        lines,
        code,
      );
      if (code !== fake) assert.equal(evidence.coverage.status, 'partial');
    }
  }
  const code =
    'from sensor import value\ndef unfinished():\n    from hidden import alternate\n    result = (\n';
  const files = new Map([
    ['sensor.py', 'value=1'],
    ['hidden.py', 'alternate=1'],
    ['client.py', code],
  ]);
  const docs = new Map(
    [...files].map(([file, s]) => [
      file,
      { file, meta: { size: Buffer.byteLength(s), hash: digest(s) } },
    ]),
  );
  const graph = new ModuleReferences({
    docs,
    search: { rows: (d) => files.get(d.file).split('\n') },
    resolve: ModuleContext.prototype.resolve,
  });
  assert.deepEqual(
    graph.find('sensor.py', false, () => true, undefined, 'scope', false).hits.map((h) => h.line),
    [1],
  );
  assert.deepEqual(graph.find('hidden.py', false, () => true, undefined, 'scope', false).hits, []);
});
test('relative declarations never climb above the selected catalog or discard a possible self binding', () => {
  for (let depth = 0; depth <= 5; depth++) {
    const dirs = Array.from({ length: depth }, (_, i) => 'segment' + i);
    for (let level = 1; level <= depth + 3; level++) {
      const name = [...dirs, 'consumer.py'].join('/');
      const rows = new Map([[name, 'from ' + '.'.repeat(level) + 'sensor import reading']]);
      const targets = [];
      for (let i = 0; i <= depth; i++) {
        const file = [...dirs.slice(0, i), 'sensor.py'].join('/');
        targets.push(file);
        rows.set(file, 'reading = 1');
      }
      const docs = new Map(
        [...rows].map(([file, src]) => [
          file,
          { file, meta: { hash: digest(src), size: Buffer.byteLength(src) } },
        ]),
      );
      const graph = new ModuleReferences({
        docs,
        search: { rows: (d) => [rows.get(d.file)] },
        resolve: ModuleContext.prototype.resolve,
      });
      const expected = depth + 1 - level;
      for (const [i, target] of targets.entries()) {
        const result = graph.find(target, false, () => true, undefined, 'scope', false);
        assert.equal(
          result.hits.some((h) => h.file === name),
          i === expected,
        );
        if (expected < 0) assert.equal(result.coverage.status, 'partial');
      }
    }
  }
  const select = () => true;
  const atlas = { docs: new Map(['pkg/thing.py', 'pkg/__init__.py'].map((f) => [f, true])) };
  const edge = { type: 'py', raw: '.', names: 'thing' };
  assert.deepEqual(ModuleContext.prototype.resolve.call(atlas, 'pkg/__init__.py', edge, select), [
    'pkg/thing.py',
    'pkg/__init__.py',
  ]);
  assert.deepEqual(ModuleContext.prototype.resolve.call(atlas, 'pkg/__init__.py', edge), [
    'pkg/thing.py',
  ]);
});

test('Go reporter refuses a named event without a corresponding test start', () => {
  const events = [
    { Action: 'start', Package: 'p' },
    { Action: 'run', Package: 'p', Test: 'TestA' },
    { Action: 'pass', Package: 'p', Test: 'TestA' },
    { Action: 'pass', Package: 'p' },
  ];
  const encode = (ev) => ev.map((e) => JSON.stringify(e)).join('\n');
  assert.equal(parseReportedTests('Go test JSON', encode(events), 0).size, 1);
  for (const Action of ['pause', 'cont', 'output', 'bench']) {
    const modified = events.slice();
    modified.splice(2, 0, { Action, Package: 'p', Test: 'TestMissing' });
    assert.equal(parseReportedTests('Go test JSON', encode(modified), 0), undefined);
  }
});
test(
  'short Windows writes, cancellation and a zero-byte write cannot corrupt a mixed private extent',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-extent-write-'));
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 27);
    bytes[0] = 31;
    bytes[bytes.length - 1] = 82;
    const name = 'interior.dat',
      input = path.join(root, name),
      original = fs.open;
    let current, lease, writes, controller;
    try {
      await fs.writeFile(input, bytes);
      fs.open = async (file, flags, ...args) => {
        const handle = await original.call(fs, file, flags, ...args);
        if (typeof file === 'string' && flags === 'wx' && path.basename(file) === name) {
          lease = path.dirname(path.dirname(file));
          handle.writev = async (parts, position) => {
            writes++;
            if (current === 'no-progress') return { bytesWritten: 0 };
            if (current === 'interrupt' && writes === 2)
              controller.abort(Error('Interrupted extent copy'));
            const segment = parts[0].subarray(0, 65536);
            return handle.write(segment, 0, segment.length, position);
          };
        }
        return handle;
      };
      syncBuiltinESMExports();
      for (current of ['short', 'no-progress', 'interrupt']) {
        writes = 0;
        controller = new AbortController();
        const opening = snapshotProject(root, { stable: true, signal: controller.signal });
        if (current === 'short') {
          const capture = await opening;
          try {
            assert.deepEqual(await fs.readFile(path.join(capture.root, name)), bytes);
            assert.equal(capture.files.get(name).hash, digest(bytes));
            assert(writes > 2);
          } finally {
            await capture.close();
          }
        } else {
          await assert.rejects(
            opening,
            current === 'interrupt' ? /Interrupted extent copy/ : /finish the private project copy/,
          );
        }
        assert(writes > 0);
        await assert.rejects(fs.stat(lease), { code: 'ENOENT' });
        assert.equal(digest(await fs.readFile(input)), digest(bytes));
      }
    } finally {
      fs.open = original;
      syncBuiltinESMExports();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
    }
  },
);
async function archive(s) {
  const h = createHash('sha256');
  for await (const b of workspaceTar(s, { verifyContents: true }, '', false)) h.update(b);
  return h.digest('hex');
}
test('compact command inputs retain exact archive bytes and immutable file evidence across mixed representations', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pack-oracle-'));
  let flat, compact;
  try {
    await fs.mkdir(path.join(root, 'shelf'));
    for (const [name, data] of [
      ['one.js', 'const value=2;\n'],
      ['shelf/two.js', 'const value=2;\n'],
      ['shelf/binary.bin', Buffer.from([0, 255, 1])],
      ['empty.txt', ''],
      ['larger.txt', 'a'.repeat(70000)],
      ['run.sh', '#!/bin/sh\necho sample\n'],
    ])
      await fs.writeFile(path.join(root, name), data);
    flat = await snapshotProject(root, { stable: true });
    compact = await snapshotProject(root, { stable: true, commandInputs: true });
    assert.deepEqual(flat.files, compact.files);
    assert.deepEqual(flat.excluded, compact.excluded);
    assert.equal(flat.total, compact.total);
    assert(compact.commandInputs.has('one.js'));
    assert(!compact.commandInputs.has('larger.txt'));
    assert.equal(
      compact.commandInputs.source('one.js', compact.files.get('one.js')),
      'const value=2;\n',
    );
    assert.equal(
      compact.commandInputs.source('shelf/binary.bin', compact.files.get('shelf/binary.bin')),
      null,
    );
    assert.equal(compact.commandInputs.source('empty.txt', compact.files.get('empty.txt')), '');
    const reader = compact.commandInputs.reader();
    const sample = await reader('one.js', compact.files.get('one.js'));
    assert.equal(sample.byteLength, sample.buffer.byteLength);
    sample.fill(77);
    await fs.writeFile(path.join(root, 'one.js'), 'replacement text');
    assert.equal(await archive(flat), await archive(compact));
    assert.throws(
      () =>
        compact.commandInputs.source('one.js', {
          ...compact.files.get('one.js'),
          hash: digest('other'),
        }),
      /reviewed/,
    );
    await fs.appendFile(compact.commandInputs.path, 'x');
    await assert.rejects(archive(compact), /reviewed/);
  } finally {
    await flat?.close();
    await compact?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

const args = ['node', '--test', '--test-reporter=tap', 'probe.cjs'],
  image = 'sha256:' + '1'.repeat(64);
const tap = (labels) =>
  [
    'TAP version 13',
    ...labels.map(
      ([name, status], i) =>
        (status === 'fail' ? 'not ok' : 'ok') +
        ' ' +
        (i + 1) +
        ' - ' +
        name +
        (status === 'skip' ? ' # SKIP muted' : ''),
    ),
    '1..' + labels.length,
  ].join('\n');
function accepted(history, order, rows, options = {}) {
  const code = rows.some(([, v]) => v === 'fail') ? 1 : 0,
    stdout = Buffer.from(tap(rows));
  const privacy = new TerminalPrivacy();
  if (options.sensitive) privacy.includeKnown(['synthetic-private-value']);
  const result = {
    status: code ? 'failed' : 'completed',
    exitCode: code,
    output: privacy.transcript(stdout, Buffer.alloc(0)),
  };
  registerReportedTests(result, args, options.image ?? image, stdout, Buffer.alloc(0), privacy);
  return history.compare(
    {
      argv: args,
      cwd: options.cwd ?? '',
      reportOrder: order,
      snapshot: { privacyRevision: options.policy ?? 'p' },
    },
    result,
  );
}
test('verified report comparison separates unchanged failures, new failures, recoveries and absent records at the same nonzero exit', () => {
  const history = new TestReportHistory();
  const earlier = [
    ['alpha', 'pass'],
    ['beta', 'fail'],
    ['gamma', 'fail'],
    ['delta', 'skip'],
    ['gone', 'pass'],
  ];
  const later = [
    ['alpha', 'fail'],
    ['beta', 'pass'],
    ['gamma', 'fail'],
    ['delta', 'pass'],
    ['added', 'pass'],
  ];
  assert.equal(accepted(history, history.prepare(), earlier), undefined);
  const old = history.prepare(),
    recent = history.prepare();
  assert.deepEqual(accepted(history, recent, later), {
    reporter: 'TAP',
    matched: 4,
    newlyFailing: 1,
    recovered: 1,
    stillFailing: 1,
    added: 1,
    absent: 1,
    skipped: 1,
    newlyFailingOutputLines: [2],
  });
  assert.equal(accepted(history, old, earlier), undefined);
  assert.equal(accepted(history, history.prepare(), earlier, { sensitive: true }), undefined);
  assert.equal(
    accepted(history, history.prepare(), earlier, { image: 'sha256:' + '2'.repeat(64) }),
    undefined,
  );
  assert.equal(accepted(history, history.prepare(), earlier, { cwd: 'tests' }), undefined);
  assert.equal(accepted(history, history.prepare(), earlier, { policy: 'other' }), undefined);
  assert(!JSON.stringify(history).includes('alpha'));
});
test('complete supported reporter forms only; unknown or inconsistent evidence abstains', () => {
  assert.equal(reportFormat(['node', '--test', '--test-reporter', 'tap']), 'TAP');
  assert.equal(reportFormat(['node', '--test', '--test-reporter=./custom.mjs']), null);
  for (const input of [
    tap([
      ['repeat', 'pass'],
      ['repeat', 'pass'],
    ]),
    'TAP version 13\nok 1 - first\n1..2',
    'TAP version 13\nok 1 - first\nBail out!\n1..1',
    'TAP version 13\nnot ok 1 - first\n1..1',
  ]) {
    assert.equal(parseReportedTests('TAP', input, 0), undefined);
  }
  const unittest =
    'test_x (probe.Case.test_x) ... ok\ntest_y (probe.Case.test_y) ... FAIL\n====================\nFAIL: detail\n--------------------\nRan 2 tests in 0.005s\n\nFAILED (failures=1)';
  assert.equal(parseReportedTests('Python unittest', unittest, 1).size, 2);
  assert.equal(parseReportedTests('Python unittest', unittest.replace('Ran 2', 'Ran 3'), 1), undefined);
  const go = [
    { Action: 'start', Package: 'unit' },
    { Action: 'run', Package: 'unit', Test: 'TestA' },
    { Action: 'fail', Package: 'unit', Test: 'TestA' },
    { Action: 'fail', Package: 'unit' },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
  assert.equal(parseReportedTests('Go test JSON', go, 1).size, 1);
  assert.equal(
    parseReportedTests('Go test JSON', go.split('\n').slice(0, -1).join('\n'), 1),
    undefined,
  );
});

test('generated complete reports preserve each terminal status and reject inconsistent evidence', () => {
  let state = 792403;
  const next = (n) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n;
  for (let trial = 0; trial < 200; trial++) {
    const cases = Array.from({ length: 2 + next(10) }, (_, i) => [
      'test_' + i,
      ['pass', 'fail', 'skip'][next(3)],
    ]);
    const nf = cases.filter(([, s]) => s === 'fail').length,
      ns = cases.filter(([, s]) => s === 'skip').length;
    const exit = nf ? 1 : 0;
    const go = [
      { Action: 'start', Package: 'q' },
      ...cases.flatMap(([Test, s]) => [
        { Action: 'run', Package: 'q', Test },
        { Action: s, Package: 'q', Test },
      ]),
      { Action: nf ? 'fail' : 'pass', Package: 'q' },
    ];
    const goText = go.map((x) => JSON.stringify(x)).join('\n');
    const py = cases.map(
      ([id, s]) =>
        id + ' (q.C.' + id + ') ... ' + { pass: 'ok', fail: 'FAIL', skip: "skipped 'outside'" }[s],
    );
    const summary = [...(nf ? ['failures=' + nf] : []), ...(ns ? ['skipped=' + ns] : [])];
    py.push(
      '--------------------',
      'Ran ' + cases.length + ' tests in 0.004s',
      '',
      (nf ? 'FAILED' : 'OK') + (summary.length ? ' (' + summary.join(', ') + ')' : ''),
    );
    for (const [fmt, body] of [
      ['TAP', tap(cases)],
      ['Go test JSON', goText],
      ['Python unittest', py.join('\n')],
    ]) {
      const got = parseReportedTests(fmt, body, exit);
      assert.deepEqual(
        [...got.values()].map((r) => r.status),
        cases.map(([, s]) => s),
      );
      assert.equal(parseReportedTests(fmt, body, 1 - exit), undefined);
      assert.equal(parseReportedTests(fmt, body + '\nforeign terminal record', exit), undefined);
    }
    const wrong = [...go.slice(0, -1), { Action: nf ? 'pass' : 'fail', Package: 'q' }]
      .map((x) => JSON.stringify(x))
      .join('\n');
    assert.equal(parseReportedTests('Go test JSON', wrong, exit), undefined);
    assert.equal(
      parseReportedTests('Python unittest', py.slice(0, -1).concat('OK (errors=423)').join('\n'), exit),
      undefined,
    );
    const mid = tap(cases).split('\n');
    mid.splice(2, 0, mid.pop());
    assert.equal(parseReportedTests('TAP', mid.join('\n'), exit), undefined);
  }
});

test('packed command captures support concurrent reads and share one lease release', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-parallel-pack-'));
  let snapshot;
  try {
    const bodies = new Map(
      Array.from({ length: 23 }, (_, i) => ['s' + i + '.bin', Buffer.alloc(25999 + i, i + 1)]),
    );
    await Promise.all([...bodies].map(([f, b]) => fs.writeFile(path.join(root, f), b)));
    snapshot = await snapshotProject(root, { stable: true, commandInputs: true });
    const read = snapshot.commandInputs.reader();
    await Promise.all(
      [...bodies, ...bodies].reverse().map(async ([name, bytes]) => {
        assert.deepEqual(await read(name, snapshot.files.get(name)), bytes);
      }),
    );
    const first = snapshot.close();
    assert.equal(first, snapshot.close());
    await first;
    await assert.rejects(fs.stat(snapshot.parent), { code: 'ENOENT' });
    assert.throws(() => snapshot.commandInputs.reader(), /reviewed/);
  } finally {
    await snapshot?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
