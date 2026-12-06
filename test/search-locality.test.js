import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SearchPages, readSearchBytes } from '../lib/coding/search-pages.js';
import { ManagedSourceWire } from '../lib/coding/source-wire.js';
import { compactSearchPage } from '../lib/coding/search-wire.js';
import { packSourceWindows } from '../lib/coding/window-wire.js';
import { EvidenceReader, readWindowBlocks } from './source-traffic-oracle.mjs';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { openChatBridge } from '../lib/coding/chat-tools.js';
const hash = (x) => createHash('sha256').update(x).digest('hex');

test('immutable pages own their bytes, validate digests, reclaim space, and favor small distinct contents within the same byte budget', () => {
  const pages = new SearchPages(),
    input = Buffer.from('﻿Hello 世界\r\n𝄞'),
    key = hash(input);
  assert(pages.add(key, input));
  input.fill(0);
  assert.equal(readSearchBytes(pages.get(key), key).text, '﻿Hello 世界\r\n𝄞');
  const resident = pages.get(key);
  assert.equal(pages.add(key, input), true);
  resident[0] ^= 1;
  assert.throws(() => readSearchBytes(resident, key), /changed/);
  pages.drop(key);
  assert(resident.every((b) => b === 0));
  assert.equal(pages.buffers().length, 0);
  for (let i = 0; i < 64; i++) {
    const bytes = Buffer.alloc(65536, i);
    assert(pages.add(hash(bytes), bytes));
  }
  assert.equal(pages.buffers().length, 16);
  assert.equal(pages.add('new', Buffer.from('other')), false);
  pages.clear();
  assert.equal(pages.spans.size, 0);
  assert.equal(pages.buffers().length, 0);
  const catalog = new Map();
  for (let i = 0; i < 70; i++) catalog.set(i, { hash: String(i), size: 65536 });
  for (let i = 70; i < 2570; i++) catalog.set(i, { hash: String(i), size: 1024 });
  const planned = new SearchPages(catalog);
  assert.equal(planned.cutoff.bytes, 65536);
  assert.equal(planned.cutoff.slots, 24);
  for (let i = 0; i < 24; i++) assert(planned.add('big' + i, Buffer.alloc(65536)));
  assert(!planned.add('big24', Buffer.alloc(65536)));
  for (let i = 0; i < 2500; i++) assert(planned.add('little' + i, Buffer.alloc(1024)));
  // A distribution without room for even one further medium object excludes early large files.
  for (let i = 2570; i < 4570; i++) catalog.set(i, { hash: String(i), size: 1024 });
  const plan = new SearchPages(catalog);
  assert.equal(plan.cutoff.bytes, 1024);
  assert(!plan.add('first', Buffer.alloc(65536)));
  assert(plan.add('small', Buffer.alloc(1024)));
});

test('compact literal pages round-trip all fields and opaque edit handles across mixed Unicode, multiline and repeated matches', () => {
  const wire = new ManagedSourceWire();
  for (let seed = 0; seed < 65; seed++) {
    const files = ['src/first.ts', 'modules/second.cc', 'notes/source.py'],
      matches = [];
    const revisions = Object.fromEntries(files.map((f) => [f, hash(f)]));
    for (let i = 0; i < 6 + (seed % 35); i++) {
      const file = files[seed % 2 ? i % files.length : 0],
        line = 3 + (i % (seed + 1)),
        multi = seed % 3 === 0;
      matches.push({
        file,
        line,
        column: 2,
        endLine: line + (multi ? 1 : 0),
        endColumn: 9,
        excerptColumn: 1,
        text:
          (i + seed) % 5
            ? '  显示: source { "code": [true] } ' +
              'description repeated in the source fixture '.repeat(3)
            : multi
              ? 'literal\n𝄞'
              : '个',
        endsLine: i % 7 !== 0,
        match: 'tc_match_' + hash(seed + '-' + i).slice(0, 24),
        ...(i % 11 === 0 && { contextFrom: 1 }),
      });
    }
    const value = { matches, revisions, nextOffset: seed % 2 ? null : 123456 };
    const display = wire.present('search_project', value, {}, wire.begin(), [], 0, 4, true).wire;
    new EvidenceReader(4).check('search_project', value, display, {});
    const page = JSON.parse(display);
    assert(page.defaults);
    for (const [file, base] of page.files) {
      assert.equal(wire.arguments('edit_lines', { file, base }, 4).base, revisions[file]);
      assert.throws(
        () => wire.arguments('edit_lines', { file: 'elsewhere.ts', base }, 4),
        /unavailable/,
      );
    }
    const idx = page.columns.indexOf('match');
    for (const [i, row] of page.matches.entries())
      assert.equal(wire.arguments('replace_match', { match: row[idx] }, 4).match, matches[i].match);
  }
  assert.equal(compactSearchPage({ matches: [], revisions: {} }, 'unchanged'), 'unchanged');
  assert.equal(
    compactSearchPage({ matches: Array(12).fill({ future: true }), revisions: {} }, 'legacy'),
    'legacy',
  );
});

test('overlapping exact windows are independently reconstructible in request order; partial lines and conflicting witnesses keep the ordinary format', () => {
  const lines = Array.from({ length: 56 }, (_, i) =>
    i % 9 === 0
      ? ''
      : i % 7 === 0
        ? '{"windows":[{}]}'
        : 'line ' +
          i +
          ' plain source with sufficient distinct content and Unicode 𝄞 repeated for qualification.',
  );
  const make = (first, last, extra = {}) => ({
    file: 'pages/a.ts',
    hash: hash('a'),
    totalLines: lines.length,
    first,
    last,
    column: 1,
    next: { line: last + 1, column: 1 },
    text: lines.slice(first - 1, last).join('\n'),
    ...extra,
  });
  const wire = new ManagedSourceWire(),
    value = { sources: [make(7, 29, { matchColumn: 5 }), make(1, 20), make(23, 35), make(48, 52)] },
    args = { windows: [{}, {}, {}, {}] };
  const packet = wire.present('project_context', value, args, wire.begin(), [], 0, 4, true);
  const decoded = readWindowBlocks(packet.wire);
  assert(decoded);
  assert.deepEqual(
    decoded.map((x) => x.text),
    value.sources.map((x) => x.text),
  );
  assert.equal(decoded[0].matchColumn, 5);
  const reader = new EvidenceReader(4);
  reader.check('project_context', value, packet.wire, args);
  const [a, b] = decoded;
  assert.equal(packSourceWindows([a, { ...b, column: 5 }], 'legacy'), 'legacy');
  assert.equal(packSourceWindows([a, { ...b, next: { line: 20, column: 9 } }], 'legacy'), 'legacy');
  assert.equal(
    packSourceWindows([a, { ...b, text: b.text.replace('line 10', 'Line 10') }], 'legacy'),
    'legacy',
  );
  assert.equal(packSourceWindows([a, { ...b, base: 'another' }], 'legacy'), 'legacy');
  assert.equal(packSourceWindows([a, { ...b, file: 'another.ts' }], 'legacy'), 'legacy');
  const tiny = make(1, 1);
  assert.equal(packSourceWindows([tiny, tiny], 'unchanged'), 'unchanged');
});

test('concurrent lookups share validated inventory only before the check starts; subsequent edits, staged content, new names and tightened privacy are visible', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-locality-test-')),
    root = path.join(tmp, 'project');
  await fs.mkdir(root);
  for (let i = 0; i < 80; i++)
    await fs.writeFile(
      path.join(root, 'item' + i + '.ts'),
      'export const item' + i + ' = ' + i + ';\n',
    );
  const snap = await snapshotProject(root),
    ws = new ChatWorkspace({
      project: { id: 'locality-test', snapshot: snap },
      largeProject: true,
      task: 'Adjust one declaration',
    });
  let bridge, client;
  t.after(async () => {
    await client?.close();
    await bridge?.close();
    await ws.close();
    await snap.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const search = (text, opts = {}) => ws.invoke('search_project', { text, ...opts });
  await search('not-in-this-project');
  assert(ws.search.blobs.pages.spans.size >= 80);
  assert.equal(ws.search.blobs.written, 0);
  let calls = 0;
  const fresh = ws.search.fresh.bind(ws.search);
  ws.search.fresh = async () => {
    calls++;
    return fresh();
  };
  const jobs = await Promise.all([
    search('item2'),
    ws.invoke('list_files', { query: 'item' }),
    search('item6'),
  ]);
  assert.equal(calls, 1);
  assert(jobs[0].matches.length && jobs[1].files.length && jobs[2].matches.length);
  let release, entered;
  const gate = new Promise((r) => (release = r)),
    started = new Promise((r) => (entered = r));
  ws.search.fresh = async () => {
    calls++;
    const view = await fresh();
    if (entered) {
      entered();
      entered = null;
      await gate;
    }
    return view;
  };
  const before = search('changed-private-probe');
  await started;
  await fs.writeFile(path.join(root, 'item0.ts'), 'changed-private-probe\n');
  const after = search('changed-private-probe');
  release();
  assert.equal((await before).matches.length, 0);
  assert.equal((await after).matches[0].file, 'item0.ts');
  assert.equal(calls, 3);
  await fs.writeFile(path.join(root, 'added.ts'), 'export const added = 3;');
  assert((await ws.invoke('list_files', { query: 'added' })).files.includes('added.ts'));
  await fs.writeFile(path.join(root, '.tracecodeignore'), 'item0.ts');
  assert.equal((await search('changed-private-probe')).matches.length, 0);

  // A real MCP client can edit using an unchanged handle from a compact result.
  await fs.writeFile(
    path.join(root, 'quotes.ts'),
    'let licensedReading = 1; // a recorded source line with an intentional duplicate\n'.repeat(30),
  );
  bridge = await openChatBridge(ws, ws.signal);
  const config = path.join(tmp, 'bridge.json');
  await fs.writeFile(
    config,
    JSON.stringify({ url: bridge.url, key: bridge.key, wire: 4, readOnly: false, largeProject: true }),
    { mode: 0o600 },
  );
  client = new Client({ name: 'locality-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../bin/chat-mcp.js', import.meta.url)), config],
      stderr: 'ignore',
    }),
  );
  const tool = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert(!response.isError, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  };
  const page = await tool('search_project', { text: 'licensedReading', path: 'quotes.ts' });
  assert(page.defaults && page.matches.length === 30);
  const token = page.matches[4][page.columns.indexOf('match')];
  assert.match(token, /^m[A-Za-z0-9_-]{16}$/);
  const edited = await tool('replace_match', { match: token, text: 'visibleReading' });
  assert.equal(edited.saved, true);
  const body = (await fs.readFile(path.join(root, 'quotes.ts'), 'utf8')).split('\n');
  assert.match(body[4], /visibleReading/);
  assert.match(body[3], /licensedReading/);
});
