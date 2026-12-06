import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { buildSelection } from '../lib/coding/selection.js';
import { openSource, saveSource, sourceDiff } from '../lib/coding/editor.js';
import { packetRead, readRange } from '../lib/coding/packet-mcp.js';
import { clientArgs } from '../lib/coding/providers.js';
import { CodingDesk } from '../lib/coding/controller.js';
import { startWorkbench } from '../lib/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

async function sample(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-context-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  for (const [f, body] of Object.entries(files)) {
    const dest = path.join(root, f);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, body);
  }
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  return { id: 'project', snapshot };
}
const projectFiles = {
  'src/button.ts':
    "import { reserve as save } from './index.js';\nexport function confirmButton() {\n  return save(2);\n}\nexport function unrelated(){return 'irrelevant';}\n",
  'src/index.ts': "export {reserve} from './service.js';\n",
  'src/service.ts':
    "import {rate} from './rules.js';\nexport function reserve(quantity:number){\n  return rate(quantity);\n}\n",
  'src/rules.ts': 'export const rate = (quantity:number) => quantity * 3;\n',
  'src/noise.ts': 'unrelated and never imported\n'.repeat(500),
};
const source = { kind: 'source', file: 'src/button.ts', line: 3 };
test('source selection resolves aliased reexports and second-hop symbols, with exact budget accounting', async (t) => {
  const p = await sample(t, projectFiles),
    packet = buildSelection(p, source, 4096);
  assert.deepEqual(
    packet.ledger.map((x) => [x.file, x.first, x.last]),
    [
      ['src/button.ts', 2, 4],
      ['src/button.ts', 1, 1],
      ['src/index.ts', 1, 1],
      ['src/service.ts', 2, 4],
      ['src/rules.ts', 1, 1],
      ['src/service.ts', 1, 1],
    ],
  );
  assert.match(packet.content, /3 \|   return save\(2\);/);
  assert.ok(!packet.content.includes('unrelated'));
  assert.equal(packet.metrics.bytes, Buffer.byteLength(packet.content));
  assert.ok(packet.metrics.bytes <= 4096);
  assert.ok(packet.metrics.projectBytes > packet.metrics.bytes * 8);
  const other = buildSelection(p, source, 4096);
  assert.equal(other.content, packet.content);
  await writeFile(path.join(p.snapshot.origin, 'src/service.ts'), 'changed');
  const stale = buildSelection(p, source, 4096);
  assert.ok(!stale.content.includes('return rate'));
  assert.ok(stale.notes.some((n) => n.includes('service.ts')));
});
test('bounded packing retains withheld ranges and serves checked follow-up lines over real stdio MCP', async (t) => {
  const p = await sample(t, {
    'long.ts':
      'export function extensive(){\n' +
      Array.from({ length: 260 }, (_, i) => '  // evidence ' + i + ' ' + 'é'.repeat(100)).join('\n') +
      '\n}\n',
  });
  const packet = buildSelection(p, { kind: 'source', file: 'long.ts', line: 125 }, 4096);
  assert.ok(packet.metrics.lines < packet.metrics.identifiedLines);
  assert.ok(packet.metrics.bytes <= 4096);
  const dir = p.snapshot.parent;
  await writeFile(
    path.join(dir, packet.id + '.json'),
    JSON.stringify({ root: p.snapshot.origin, packet, task: 'Explain the selected block.' }),
  );
  const cli = new Client({ name: 'desktop-test', version: '1' });
  t.after(() => cli.close());
  await cli.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../bin/selection-mcp.js', import.meta.url)), dir],
      stderr: 'pipe',
    }),
  );
  const result = await cli.callTool({ name: 'get_selection', arguments: { revision: packet.id } });
  assert.match(result.content[0].text, /Explain the selected block/);
  assert.ok(existsSync(path.join(dir, packet.id + '.read')));
  const extra = await cli.callTool({
    name: 'read_selection_source',
    arguments: { revision: packet.id, file: 'long.ts', first: 250, last: 251 },
  });
  assert.match(extra.content[0].text, /250 \|   \/\/ evidence 248/);
  assert.throws(
    () => readRange(dir, { revision: packet.id, file: '../not-selected', first: 1, last: 1 }),
    /listed range/,
  );
  await writeFile(path.join(p.snapshot.origin, 'long.ts'), 'external edit');
  assert.throws(() => packetRead(dir, packet.id), /Source changed/);
});
test('the editor modifies the original, preserves encoding, reports working diffs and refuses stale saves', async (t) => {
  const p = await sample(t, {
    'script.ts': '\uFEFF// crème\r\nlet a = 1;\r\n',
    'binary.bin': Buffer.from([0, 1, 2]),
  });
  const orig = openSource(p, 'script.ts');
  saveSource(p, { file: orig.file, hash: orig.hash, text: '// crème\nlet a = 2;\n' });
  assert.equal(
    await readFile(path.join(p.snapshot.origin, orig.file), 'utf8'),
    '\uFEFF// crème\r\nlet a = 2;\r\n',
  );
  assert.match(sourceDiff(p, orig.file).diff, /\+let a = 2/);
  assert.throws(
    () => saveSource(p, { file: orig.file, hash: orig.hash, text: 'unexpected' }),
    /changed on disk/,
  );
  assert.throws(() => openSource(p, '../script.ts'), /captured/);
  assert.throws(() => openSource(p, 'binary.bin'), /UTF-8/);
});
test('preparation worker and provider registration keep project code and task text out of process arguments', async (t) => {
  const p = await sample(t, projectFiles),
    studio = {
      require: (id) => {
        assert.equal(id, p.id);
        return p;
      },
    },
    desk = new CodingDesk(studio, () => {});
  const packet = await desk.call('select', { project: p.id, selection: source, budget: 4096 });
  assert.match(packet.content, /return save/);
  const s = { dir: p.snapshot.parent, revisions: [] };
  desk.persist(s, { revision: packet.id, task: 'PRIVATE USER TASK' }, p);
  for (const id of ['claude', 'codex']) {
    const args = clientArgs(id, 'task', s.dir, s.revision);
    assert.ok(args.includes('--'));
    assert.match(args.join(' '), /get_selection/);
    assert.ok(!args.join(' ').includes('PRIVATE USER TASK'));
    assert.ok(!args.join(' ').includes('return save'));
  }
  assert.match(packetRead(s.dir, s.revision), /PRIVATE USER TASK/);
  await desk.disposeProject(p);
  await desk.close();
});
test('an authenticated desktop workspace and browser Studio keep independent access boundaries', async (t) => {
  const p = await sample(t, { 'doc.md': 'Hello' }),
    wb = await startWorkbench({
      root: p.snapshot.origin,
      db: ':memory:',
      port: 0,
      desktop: { key: 'only-the-native-window' },
    });
  t.after(() => wb.close());
  assert.equal((await fetch(wb.origin + '/studio-api/state')).status, 403);
  const r = await fetch(wb.origin + '/studio-api/state', {
    headers: { 'x-tracecode-desktop': 'only-the-native-window' },
  });
  assert.deepEqual(await r.json(), { project: null });
});
test('schema selection returns table definition and catalog facts while avoiding neighboring row data', async (t) => {
  const p = await sample(t, {
    'schema.sql': 'CREATE TABLE parcels(id INTEGER);\nINSERT INTO parcels VALUES (12345);\n',
  });
  p.run = {
    schema: {
      tables: [
        {
          id: 'main.parcels',
          name: 'parcels',
          kind: 'table',
          columns: [{ name: 'id', type: 'INTEGER' }],
        },
      ],
      edges: [],
    },
    target: { scripts: ['schema.sql'] },
  };
  const packet = buildSelection(p, { kind: 'relation', table: 'main.parcels' }, 4096);
  assert.match(packet.content, /CREATE TABLE parcels/);
  assert.ok(!packet.content.includes('12345'));
});
