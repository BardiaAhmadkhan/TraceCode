import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { interpretTask } from '../lib/coding/task-intent.js';
import { referenceImage } from '../lib/coding/reference-image.js';
import { styleSources } from '../lib/coding/style-source.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { CodingDesk } from '../lib/coding/controller.js';
async function project(t, files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-brief-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  await Promise.all(
    Object.entries(files).map(async ([file, text]) => {
      const name = path.join(dir, file);
      await mkdir(path.dirname(name), { recursive: true });
      await writeFile(name, text);
    }),
  );
  const snapshot = await snapshotProject(dir);
  t.after(() => snapshot.close());
  return { id: 'p', snapshot, targets: [{ kind: 'TypeScript', entry: 'src/service.ts' }] };
}
test('task focus distinguishes appearance, data, diagnosis, explanations and an explicit correction', () => {
  for (const [text, kind] of [
    ['The label is hard to read on mobile', 'visual'],
    ['Change the database transaction for inventory', 'backend'],
    ['The order freezes and times out', 'diagnose'],
    ['Walk me through this function', 'explain'],
    ['Make it better', 'general'],
  ])
    assert.equal(interpretTask(text).intent, kind);
  assert.equal(interpretTask('improve database performance', 'visual').intent, 'visual');
  assert.throws(() => interpretTask('hello', 'unknown'));
});
test('project-wide preparation ranks real matches within budget, honors exclusions, and abstains without a match', async (t) => {
  const files = Object.fromEntries(
    Array.from({ length: 220 }, (_, i) => [
      'noise/module' + i + '.ts',
      'export const unrelated' + i + ' = "marker";',
    ]),
  );
  Object.assign(files, {
    'src/service.ts': 'export function reserveInventory(){\n  return "reservation deadline";\n}\n',
    'src/pricing.ts': 'export const shippingFee = 7;',
  });
  const p = await project(t, files),
    desk = new ProjectBriefs(p);
  t.after(() => desk.close());
  const args = { task: 'Explain the reservation deadline in reserveInventory.', budget: 4096 };
  const first = await desk.prepare(args);
  assert.equal(first.brief.candidates[0].file, 'src/service.ts');
  assert.equal(first.brief.coverage.paths, 222);
  assert.ok(first.metrics.bytes <= 4096);
  assert.deepEqual([...new Set(first.ledger.map((r) => r.file))], ['src/service.ts']);
  const excluded = await desk.prepare({ ...args, excluded: ['src/service.ts'] });
  assert.equal(excluded.ledger.length, 0);
  const unknown = await desk.prepare({ task: 'ObsidianZeppelin', budget: 4096 });
  assert.equal(unknown.ledger.length, 0);
  assert.match(unknown.notes.join(' '), /No verified source/);
  const direct = await desk.prepare({
    task: 'Explain shippingFee',
    selection: { kind: 'source', file: 'src/service.ts', line: 1 },
    scope: 'direct',
  });
  assert.deepEqual([...new Set(direct.ledger.map((r) => r.file))], ['src/service.ts']);
});
test('matched CSS rules have exact extents and reject ambiguous selectors, changed files and text lookalikes', async (t) => {
  const p = await project(t, {
    'ui.css':
      '.not-button { color: red; }\n.button {\n color: blue;\n}\n@media (min-width:2px) { .dup { display:block; } }\n.dup {display:none;}',
    'index.html': '<style>\nbutton {\n  padding: 5px;\n}\n</style><button>Open</button>',
  });
  const result = styleSources(p.snapshot, [
    { file: 'ui.css', selector: '.button' },
    { file: 'ui.css', selector: '.dup' },
    { file: 'ui.css', selector: 'button' },
    { file: 'index.html', selector: 'button' },
  ]);
  assert.deepEqual(
    result.map((r) => [r.file, r.first, r.last]),
    [
      ['ui.css', 2, 4],
      ['index.html', 2, 4],
    ],
  );
  await writeFile(path.join(p.snapshot.origin, 'ui.css'), 'changed');
  assert.equal(styleSources(p.snapshot, [{ file: 'ui.css', selector: '.button' }]).length, 0);
});
test('attached images survive actual MCP transport and stale source blocks delivery', async (t) => {
  const p = await project(t, { 'src/service.ts': 'export function verifyColor(){ return "blue"; }' });
  const desk = new CodingDesk(
    {
      require: (id) => {
        assert.equal(id, p.id);
        return p;
      },
    },
    () => {},
  );
  t.after(() => desk.close());
  const data = (await readFile(new URL('../web/studio/orbital-survey.png', import.meta.url))).toString(
    'base64',
  );
  const image = await desk.call('reference', { project: p.id, name: 'target.png', data });
  assert.equal(image.width, 540);
  const task = 'Make verifyColor easier to read.';
  const packet = await desk.call('prepareTask', {
    project: p.id,
    task,
    referenceId: image.id,
    selection: { kind: 'source', file: 'src/service.ts', line: 1 },
  });
  const s = { dir: p.snapshot.parent, revisions: [] };
  desk.persist(s, { task, revision: packet.id }, p);
  const cli = new Client({ name: 'reference-test', version: '1' });
  t.after(() => cli.close());
  await cli.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../bin/selection-mcp.js', import.meta.url)), s.dir],
      stderr: 'pipe',
    }),
  );
  let result = await cli.callTool({ name: 'get_selection', arguments: { revision: s.revision } });
  assert.equal(result.content[1].type, 'image');
  assert.equal(result.content[1].data, data);
  assert.match(result.content[0].text, /target.png/);
  result = await cli.callTool({ name: 'get_selection_image', arguments: { revision: s.revision } });
  assert.equal(result.content[0].data, data);
  assert.throws(() => desk.validateTask({ task: 'Different task', revision: packet.id }, p), /changed/);
  await writeFile(path.join(p.snapshot.origin, 'src/service.ts'), 'edited elsewhere');
  result = await cli.callTool({ name: 'get_selection', arguments: { revision: s.revision } });
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  const broken = Buffer.from(data, 'base64');
  broken[41] ^= 1;
  assert.throws(() => referenceImage(broken.toString('base64')));
  assert.throws(() => referenceImage(broken.subarray(0, 36).toString('base64')));
});
test('request history survives restart, separates folders, bounds records, and honors forgetting an in-flight answer', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-history-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const a = { snapshot: { origin: path.join(root, 'A') } },
    b = { snapshot: { origin: path.join(root, 'B') } },
    packet = { title: 'control', metrics: { files: 1 } };
  const first = new RequestHistory(root);
  for (let i = 0; i < 22; i++) first.add(a, String(i), packet, 'Request ' + i, 'codex', {}, 'question');
  first.add(b, 'same', packet, 'Other project', 'claude', {}, 'mcp');
  first.close();
  const next = new RequestHistory(root);
  try {
    assert.equal(next.list(a).length, 20);
    assert.equal(next.list(b).length, 1);
    next.finish(a, '21', { text: 'Answer', phase: 'complete' });
    assert.equal(next.list(a)[0].answer, 'Answer');
    next.remove(a, '21');
    next.finish(a, '21', { text: 'Late', phase: 'complete' });
    assert.equal(next.list(a).length, 19);
    assert.equal(next.list(b)[0].task, 'Other project');
  } finally {
    next.close();
  }
});
