import { verificationPrograms } from '../lib/coding/verification-programs.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectBriefs, packetNavigator } from '../lib/coding/task-briefs.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { VerificationFiles, deliverableContract, contractIssue } from '../lib/coding/request-scope.js';
import { verificationImageRef } from '../lib/coding/inspection-runtime.js';
import { toolWire } from '../lib/coding/tool-wire.js';
async function fixture(t, data) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-depth-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(data)) {
    await fs.mkdir(path.join(root, path.dirname(name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  return { id: 'depth', snapshot };
}
test('local module navigation delivers editable windows through a turn and honors exclusions, direct scope and privacy', async (t) => {
  const p = await fixture(t, {
    'src/run.ts': "import { measureSpan } from './span';\nexport const result=measureSpan(3);",
    'src/span.ts': 'export function measureSpan(value:number){\n  return value + 1;\n}',
    'src/other.ts': 'export const testOther=true;',
    'private.txt': 'secret notes',
    '.tracecodeignore': 'private.txt',
  });
  const briefs = new ProjectBriefs(p);
  t.after(() => briefs.close());
  const packet = await briefs.prepare({
    task: 'Explain how the span measurement works',
    excluded: ['src/other.ts'],
  });
  const ws = new ChatWorkspace({
    project: p,
    navigate: packetNavigator(packet),
    task: 'Improve the measurement',
  });
  t.after(() => ws.close());
  const root = await ws.handle('project_context', {});
  assert(!root.entries.some((e) => e.file === 'private.txt'));
  const dir = await ws.handle('project_context', { module: 'src' });
  assert.deepEqual(
    dir.entries.map((x) => x.file),
    ['src/run.ts', 'src/span.ts'],
  );
  const read = await ws.handle('project_context', { file: 'src/run.ts', query: 'measureSpan' });
  const target = read.sources.find((x) => x.file === 'src/span.ts');
  assert(target?.text.includes('return value'));
  assert.match(target.hash, /^[a-f0-9]{64}$/);
  const changed = await ws.handle('edit_lines', {
    file: target.file,
    base: target.hash,
    edits: [{ first: 2, last: 2, lines: ['  return value + 2;'] }],
  });
  assert(changed.saved);
  await assert.rejects(
    ws.handle('project_context', { windows: [{ file: 'src/other.ts', line: 1 }] }),
    /outside/,
  );
  const batch = await ws.handle('project_context', {
    windows: [
      { file: 'src/span.ts', line: 2, lines: 1 },
      { file: 'src/run.ts', line: 2, lines: 1 },
    ],
  });
  assert.match(batch.sources[0].text, /value \+ 2/);
  const direct = await briefs.prepare({
    task: 'Explain this file only',
    scope: 'direct',
    selection: {
      kind: 'file',
      file: 'src/run.ts',
      captureHash: p.snapshot.files.get('src/run.ts').hash,
    },
  });
  const limited = new ChatWorkspace({ project: p, navigate: packetNavigator(direct) });
  t.after(() => limited.close());
  await assert.rejects(
    limited.handle('project_context', { windows: [{ file: 'src/span.ts', line: 1 }] }),
    /outside/,
  );
});
test('unrequested verification files work across reads, search replacement and sandbox copies without changing the project', async (t) => {
  const p = await fixture(t, {
    'tests/demo.js': 'const mark = 7;\n',
    'lib.js': 'export const mark=7;\n',
  });
  const ws = new ChatWorkspace({ project: p, task: 'Improve the display' });
  t.after(() => ws.close());
  const file = 'tests/demo.js';
  const before = await ws.handle('read_file', { file });
  const stage = await ws.handle('edit_lines', {
    file,
    base: before.hash,
    edits: [{ first: 1, last: 1, lines: ['const mark = 8;'] }],
  });
  assert.equal(stage.status, 'verification_only');
  assert.equal(stage.saved, false);
  const hit = await ws.handle('search_project', { text: 'mark = 8' });
  assert.equal(hit.matches[0].file, file);
  const next = await ws.handle('replace_match', { match: hit.matches[0].match, text: 'mark = 9' });
  assert.equal(next.status, 'verification_only');
  assert.match((await ws.handle('read_file', { file })).text, /mark = 9/);
  await ws.handle('write_file', {
    file: 'tests/new.js',
    expectedHash: 'new',
    text: '// independent check\n',
  });
  const copy = await snapshotProject(p.snapshot.origin, { stable: true });
  t.after(() => copy.close());
  await ws.verificationFiles.apply(copy);
  assert.match(await fs.readFile(path.join(copy.root, file), 'utf8'), /mark = 9/);
  assert.equal(await fs.readFile(path.join(p.snapshot.origin, file), 'utf8'), 'const mark = 7;\n');
  await assert.rejects(fs.access(path.join(p.snapshot.origin, 'tests/new.js')));
  await fs.writeFile(path.join(p.snapshot.origin, file), '// external edit');
  await assert.rejects(ws.handle('read_file', { file }), /changed/);
});
test('requested durable tests and scoped project conventions remain durable', async (t) => {
  const p = await fixture(t, {
      'tests/demo.js': 'const ok=1;\n',
      'module/AGENTS.md': 'Changes must include regression tests.',
    }),
    root = p.snapshot.origin;
  for (const task of [
    'Add regression tests for ordering',
    'Fix the failing tests',
    'Edit tests/demo.js',
  ])
    assert.equal(new VerificationFiles(root, task).ephemeral('tests/demo.js'), false);
  assert.equal(
    new VerificationFiles(root, 'Improve the widget', ['tests/demo.js']).ephemeral('tests/demo.js'),
    false,
  );
  assert.equal(
    new VerificationFiles(root, 'Improve the widget').ephemeral('module/tests/ok.js'),
    false,
  );
  assert.equal(new VerificationFiles(root, 'Do not edit tests').ephemeral('module/tests/ok.js'), true);
  const ws = new ChatWorkspace({ project: p, task: 'Add unit tests for sorting' });
  t.after(() => ws.close());
  const r = await ws.handle('write_file', {
    file: 'tests/new.js',
    expectedHash: 'new',
    text: 'const ok=1;',
  });
  assert(r.saved);
  assert.equal(await fs.readFile(path.join(root, 'tests/new.js'), 'utf8'), 'const ok=1;');
});
test('closed JSON contracts distinguish a scalar from commentary and bind an origin to evidence', () => {
  const common =
    ' Write help/reply.json for support with exactly these fields: case, answer and state. Include only these facts.';
  const c = deliverableContract('Determine the compact duration for playback.' + common),
    doc = (answer) => JSON.stringify({ case: 1, answer, state: 'open' });
  assert(c);
  assert(contractIssue(c, c.file, doc('the display returns 5:20')));
  assert.equal(contractIssue(c, c.file, doc('5:20')), null);
  assert(contractIssue(c, c.file, '{}'));
  assert.equal(contractIssue(c, 'other.json', '{}'), null);
  const u = deliverableContract('Determine the public URL for notes/one.md.' + common);
  assert(contractIssue(u, u.file, doc('https://example.org/notes/one/')));
  assert.equal(contractIssue(u, u.file, doc('/notes/one/')), null);
  assert.equal(
    contractIssue(u, u.file, doc('https://example.org/notes/one/'), (s) => s === 'https://example.org'),
    null,
  );
  const explicit = deliverableContract('Determine the absolute URL for notes/one.md.' + common);
  assert.equal(contractIssue(explicit, explicit.file, doc('https://example.org/notes/one/')), null);
  assert.equal(deliverableContract('Explain that JSON file.'), null);
});
test('compact read transport retains coordinates, text and continuation, and runtime selection is request-specific', () => {
  const value = {
    file: 'a.js',
    hash: 'a'.repeat(64),
    totalLines: 20,
    line: 1,
    first: 1,
    last: 6,
    next: { line: 7, column: 1 },
    text: 'const a="a";\n'.repeat(6),
  };
  const wire = toolWire('read_file', value),
    split = wire.indexOf('\n');
  assert.deepEqual({ ...JSON.parse(wire.slice(0, split)), text: wire.slice(split + 1) }, value);
  assert(Buffer.byteLength(wire) < Buffer.byteLength(JSON.stringify(value)));
  assert(verificationImageRef(['go.mod'], ['go']));
  assert(!verificationImageRef(['src/game.js'], ['go']));
  assert(!verificationImageRef(['go.mod'], ['node']));
});
test('executing an inspected absolute executable selects its discovered image through literal wrappers', () => {
  const files = ['go.mod', 'app.py'];
  const cases = [
    [['/usr/local/go/bin/go', 'test', './...'], 'go'],
    [['/usr/local/bin/python3.13', '-c', 'print(3)'], 'python3.13'],
    [['/usr/bin/env', 'TMPDIR=/tmp', '/usr/local/bin/python3', '-c', 'print(3)'], 'python3'],
    [['/bin/sh', '-lc', 'cd /work && /usr/local/bin/python3 -c "print(3)"'], 'python3'],
    [['sh', '-c', "python3 - <<'PY'\nprint(3)\nPY"], 'python3'],
  ];
  for (const [argv, tool] of cases) {
    const programs = verificationPrograms(argv);
    assert(programs.includes(tool), JSON.stringify(argv));
    assert.equal(verificationImageRef(files, programs), verificationImageRef(files, [tool]));
  }
  assert.deepEqual(verificationPrograms(['./scripts/python3']), []);
  assert(!verificationPrograms(['sh', '-c', 'echo python3']).includes('python3'));
  assert(!verificationPrograms(['sh', '-c', '"$tool" test']).includes('go'));
});
