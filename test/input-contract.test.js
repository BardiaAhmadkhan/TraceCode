import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inputContractChanges } from '../lib/coding/input-contract.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ProjectBriefs, packetNavigator } from '../lib/coding/task-briefs.js';
import { ChatDesk } from '../lib/coding/chat.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { randomUUID } from 'node:crypto';

test('input-property evidence is tied to a previously defined function parameter and an actual parsed lookup', () => {
  const old = 'def take(sample):\n    return True\n';
  assert.deepEqual(
    inputContractChanges('shapes.py', old, old.replace('True', "sample.get('reading') is not None")),
    [{ line: 2, receiver: 'sample', key: 'reading' }],
  );
  assert.deepEqual(inputContractChanges('shapes.py', old, old.replace('True', "sample['enabled']")), [
    { line: 2, receiver: 'sample', key: 'enabled' },
  ]);
  for (const expr of [
    "other.get('reading')",
    'sample.get(field)',
    "True # sample.get('reading')",
    "sample.get('two-words')",
  ]) {
    assert.deepEqual(inputContractChanges('shapes.py', old, old.replace('True', expr)), []);
  }
  assert.deepEqual(
    inputContractChanges(
      'shapes.py',
      old,
      old + "def another(sample):\n    return sample.get('another')\n",
    ),
    [],
  );
  const js = 'function selected(entry){ return true; }';
  for (const expr of ["entry['active']", 'entry.active', "entry.get('active')"])
    assert.deepEqual(inputContractChanges('test.ts', js, js.replace('true', expr)), [
      { line: 1, receiver: 'entry', key: 'active' },
    ]);
  assert.deepEqual(inputContractChanges('test.ts', js, js.replace('true', 'other.active')), []);
  assert.deepEqual(inputContractChanges('test.ts', js, js.replace('true', 'entry[key]')), []);
  assert.deepEqual(inputContractChanges('test.ts', js, js.replace('true', 'entry.')), []);
  assert.deepEqual(inputContractChanges('test.go', js, js.replace('true', 'entry.active')), []);
  assert.deepEqual(
    inputContractChanges('test.ts', js + ' '.repeat(80000), js.replace('true', 'entry.active')),
    [],
  );
  assert.deepEqual(
    inputContractChanges(
      'test.ts',
      js.replace('true', 'entry.active'),
      js.replace('true', 'entry.active && true'),
    ),
    [],
  );
});
test('the user-authorized source map reaches the managed client and the saved edit reports the new lookup', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-input-contract-'));
  const cleanup = [() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 })];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
  });
  const folder = path.join(root, 'project');
  const base = 'def accept(item):\n    return True\n';
  const entries = {
    'README.md':
      'Bundled source is under annex/Quartz. Other readers use the Helio source in annex/Helio. Processing lives in lab/filter.py. The command uses print/report.py.',
    'annex/Quartz/pyproject.toml': '[project]\nname="Quartz"',
    'annex/Helio/setup.py': '# packaging',
    'lab/filter.py': base,
    'print/report.py': 'def show(): return 4',
    'notes/hidden.py': 'def private_field(): return None',
    'private/masked.py': 'def withheld(): return 1',
    '.tracecodeignore': 'private/\n',
  };
  for (let i = 0; i < 64; i++)
    entries['annex/' + (i % 2 ? 'Quartz' : 'Helio') + '/metric' + i + '.py'] = 'def temp(): return 7';
  for (const [file, body] of Object.entries(entries)) {
    const dest = path.join(folder, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, body);
  }
  const snapshot = await snapshotProject(folder),
    p = { id: 'shape', snapshot };
  cleanup.push(() => snapshot.close());
  const briefs = new ProjectBriefs(p);
  cleanup.push(() => briefs.close());
  const task = 'Repair the lab filter for measurements.';
  const packet = await briefs.prepare({ task, excluded: ['notes/hidden.py'] });
  const nav = packetNavigator(packet);
  const direct = await briefs.prepare({ task, scope: 'direct', excluded: ['notes/hidden.py'] });
  assert(
    (packetNavigator(direct).applicationFiles ?? []).every((f) =>
      direct.ledger.some((row) => row.file === f),
    ),
  );
  assert.deepEqual(new Set(nav.applicationFiles), new Set(['lab/filter.py', 'print/report.py']));
  const hist = new RequestHistory(root),
    versions = new ProjectVersions(p, root, 'http://127.0.0.1');
  cleanup.push(
    () => hist.close(),
    () => versions.close(),
  );
  let actual;
  const desk = new ChatDesk(hist, {
    client: async (o) => {
      actual = o.prompt;
      o.text('Read the available project names.');
    },
  });
  await desk.start({
    p,
    provider: 'codex',
    exe: 'loopback',
    settings: { mode: 'default' },
    requestId: randomUUID(),
    prepared: { packet, task },
    versionStore: () => versions,
  });
  await desk.active?.done;
  assert.match(actual, /Application paths in the capture/);
  assert.match(actual, /print\/report.py/);
  assert(!actual.includes('private/masked.py'));
  assert(!actual.includes('notes/hidden.py'));
  const workspace = new ChatWorkspace({ project: p, largeProject: true, task });
  cleanup.push(() => workspace.close());
  const read = await workspace.invoke('read_file', { file: 'lab/filter.py' });
  const changed = await workspace.invoke('edit_lines', {
    file: read.file,
    base: read.hash,
    edits: [{ first: 2, last: 2, lines: ["    return item.get('accepted') is True"] }],
  });
  assert(changed.saved);
  assert(changed.verificationNotes.some((n) => n.includes('accepted') && n.includes('caller')));
  assert(!changed.verificationNotes.some((n) => /confirmed field|verified field/i.test(n)));
});
