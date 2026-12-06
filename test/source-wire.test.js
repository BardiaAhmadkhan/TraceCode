import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openChatBridge } from '../lib/coding/chat-tools.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ManagedSourceWire } from '../lib/coding/source-wire.js';
import { snapshotProject } from '../lib/studio/snapshot.js';

const file = 'sensor.js';
const rows = Array.from(
  { length: 18 },
  (_, i) => 'export const measurement' + i + ' = calculateReading(' + i + ', "north");',
);
const hash = (s) => createHash('sha256').update(s).digest('hex');
const revision = hash(rows.join('\n'));
const range = (first, last) => ({
  file,
  hash: revision,
  first,
  last,
  text: rows.slice(first - 1, last).join('\n'),
});
function passage(result) {
  const cut = result.wire.indexOf('\n');
  return cut < 0
    ? JSON.parse(result.wire)
    : {
        ...JSON.parse(result.wire.slice(0, cut)),
        text: result.wire.slice(cut + 1),
      };
}
function lookup(w, r, seen = [], privacy = 0, args = { query: 'measurement' }) {
  return w.present('project_context', { sources: [r] }, args, w.begin(), seen, privacy);
}
test('only acknowledged, complete, identical displayed lines can support later semantic excerpts', () => {
  const w = new ManagedSourceWire();
  const original = lookup(w, range(1, 8));
  assert.equal(passage(lookup(w, range(4, 11))).text, range(4, 11).text);
  const overlap = lookup(w, range(4, 11), [original.receipt]);
  assert.deepEqual(passage(overlap).priorLines, [[4, 8]]);
  assert.equal(passage(overlap).textFrom, 9);
  assert.equal(passage(overlap).text, rows.slice(8, 11).join('\n'));
  const replay = lookup(w, range(4, 11), [original.receipt, overlap.receipt], 0, { windows: [{}] });
  assert.equal(passage(replay).text, range(4, 11).text);
  assert.equal(passage(lookup(w, range(4, 11), [replay.receipt])).alreadyShown, true);
  // A reference never renews the original evidence.
  for (let i = 0; i < 5; i++) w.begin();
  assert.equal(passage(lookup(w, range(4, 11), [replay.receipt])).text, range(4, 11).text);
});
test('suffix and split-edge reuse works across tools and actual masking or revision changes invalidate coverage', () => {
  const w = new ManagedSourceWire();
  const get = (r) => w.present('read_file', r, { file }, w.begin(), [], 1);
  const a = get(range(1, 4)),
    b = get(range(8, 12));
  const result = passage(lookup(w, range(2, 10), [a.receipt, b.receipt], 1));
  assert.deepEqual(result.priorLines, [
    [2, 4],
    [8, 10],
  ]);
  assert.equal(result.text, rows.slice(4, 7).join('\n'));
  const repaint = { ...range(1, 4), text: '█'.repeat(27) + '\n' + rows.slice(1, 4).join('\n') };
  const masked = passage(lookup(w, repaint, [a.receipt], 1));
  assert(masked.text.startsWith('█'));
  assert(!masked.alreadyShown);
  assert.equal(passage(lookup(w, range(1, 4), [a.receipt], 2)).text, range(1, 4).text);
  const current = get(range(1, 4));
  assert.equal(
    passage(lookup(w, { ...range(1, 4), hash: hash('different') }, [current.receipt], 1)).text,
    range(1, 4).text,
  );
});
test('partial columns, missing delivery, elapsed time and oversized source never authorize an omission', () => {
  const w = new ManagedSourceWire(),
    cropped = {
      ...range(1, 5),
      column: 4,
      text: rows[0].slice(3) + '\n' + rows.slice(1, 4).join('\n') + '\n' + rows[4].slice(0, 8),
      next: { line: 5, column: 9 },
    };
  const page = w.present('read_file', cropped, {}, w.begin(), [], 0);
  assert.equal(passage(lookup(w, range(1, 5), [page.receipt])).text, range(1, 5).text);
  const exact = lookup(w, range(1, 5));
  w.deliveries.get(exact.receipt).at -= 90001;
  assert.equal(passage(lookup(w, range(1, 5), [exact.receipt])).text, range(1, 5).text);
  const huge = w.present(
    'read_file',
    { ...range(1, 1), text: 'A'.repeat(20000) },
    {},
    w.begin(),
    [],
    0,
  );
  assert(!huge.receipt);
  const whitespace = { ...range(1, 1), text: ' '.repeat(900) };
  const first = lookup(w, whitespace);
  assert.equal(passage(lookup(w, whitespace, [first.receipt])).text, whitespace.text);
});
test('bounded revision references survive large requests and cannot migrate between files or turns', () => {
  const w = new ManagedSourceWire(),
    other = new ManagedSourceWire(),
    base = w.base(file, revision);
  assert.equal(w.arguments('edit_lines', { file, base }).base, revision);
  assert.equal(w.arguments('write_file', { file, expectedHash: base }).expectedHash, revision);
  assert.throws(() => w.arguments('edit_lines', { file: 'other.js', base }), /unavailable/);
  assert.throws(() => other.arguments('edit_lines', { file, base }), /unavailable/);
  for (let i = 0; i <= 512; i++) w.base('path' + i, revision);
  assert(w.bases.size <= 512 && w.revisions.size <= 512);
  assert.equal(w.base(file, revision), base);
  assert.equal(w.arguments('edit_lines', { file, base }).base, revision);
  assert.equal(w.base('overflow.js', revision), revision);
  const one = lookup(w, { ...range(1, 8), file: 'overflow.js' });
  const another = lookup(w, { ...range(1, 8), file: 'second-overflow.js' }, [one.receipt]);
  assert.equal(passage(another).text, range(1, 8).text);
});
test('versioned bridge enforces normal read coverage, privacy and editing scope for both revision forms', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-wire-'));
  let snap, ws, bridge, ro, readBridge;
  try {
    await fs.writeFile(path.join(root, file), rows.join('\n'));
    await fs.writeFile(path.join(root, 'other.js'), rows.join('\n'));
    await fs.writeFile(path.join(root, '.tracecodeignore'), 'private.js');
    await fs.writeFile(path.join(root, 'private.js'), 'hidden');
    snap = await snapshotProject(root);
    const opts = { project: { id: 'w', snapshot: snap }, task: 'Update the readings' };
    ws = new ChatWorkspace(opts);
    bridge = await openChatBridge(ws, ws.signal);
    ro = new ChatWorkspace({ ...opts, readOnly: true });
    readBridge = await openChatBridge(ro, ro.signal);
    const request = async (b, tool, args, wire = 3) => {
      const r = await fetch(b.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + b.key },
        body: JSON.stringify({ tool, args, wire }),
      });
      return r.json();
    };
    const args = { file, line: 2, lines: 1 };
    const modern = passage(await request(bridge, 'read_file', args));
    assert.equal(modern.text, rows[1]);
    const legacy = passage(await request(bridge, 'read_file', args, 2));
    assert.equal(legacy.hash, revision);
    assert.equal(
      passage(await request(bridge, 'read_file', { ...args, fullHash: true })).hash,
      revision,
    );
    assert((await request(bridge, 'read_file', { ...args, fullHash: 'yes' })).error);
    assert((await request(bridge, 'read_file', { ...args, fullHash: true }, 2)).error);
    assert.equal((await request(bridge, 'read_file', args, 1)).value.hash, revision);
    const edit = { file, base: modern.base, edits: [{ first: 3, last: 3, lines: ['other'] }] };
    assert.match((await request(bridge, 'edit_lines', edit)).error, /Read the complete lines/);
    assert.match(
      (await request(bridge, 'edit_lines', { ...edit, file: 'other.js' })).error,
      /unavailable/,
    );
    assert((await request(bridge, 'read_file', { file: 'private.js' })).error);
    assert((await request(bridge, 'edit_lines', edit, 2)).error);
    const rd = passage(await request(readBridge, 'read_file', args));
    assert.match(
      (await request(readBridge, 'edit_lines', { ...edit, base: rd.base })).error,
      /reading and answering/,
    );
    assert.match((await request(readBridge, 'edit_lines', edit)).error, /unavailable/);
    edit.edits = [{ first: 2, last: 2, lines: ['const result = 4;'] }];
    assert.equal(JSON.parse((await request(bridge, 'edit_lines', edit)).wire).saved, true);
    const current = passage(await request(bridge, 'read_file', args));
    assert.notEqual(current.base, modern.base);
    assert.equal(current.text, 'const result = 4;');
    const stale = await request(bridge, 'write_file', {
      file,
      expectedHash: modern.base,
      text: 'outdated',
    });
    assert(stale.error);
    assert((await fs.readFile(path.join(root, file), 'utf8')).includes('const result = 4;'));
  } finally {
    await readBridge?.close();
    await bridge?.close();
    await ro?.close();
    await ws?.close();
    await snap?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('the shipping MCP client acknowledges read results, replays requested ranges and keeps receipt IDs out of the conversation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-wire-mcp-'));
  let snap, ws, bridge, client;
  try {
    const root = path.join(dir, 'project');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, file), rows.join('\n'));
    snap = await snapshotProject(root);
    const navigate = async () => ({
      hits: [{ file, hash: revision, line: 5, first: 4, last: 11, reason: 'Matching declaration' }],
    });
    ws = new ChatWorkspace({
      project: { id: 'stdio-test', snapshot: snap },
      task: 'Explain measurement',
      readOnly: true,
      largeProject: true,
      navigate,
    });
    bridge = await openChatBridge(ws, ws.signal);
    const config = path.join(dir, 'bridge.json');
    await fs.writeFile(
      config,
      JSON.stringify({ url: bridge.url, key: bridge.key, wire: 3, largeProject: true, readOnly: true }),
      { mode: 0o600 },
    );
    client = new Client({ name: 'local-delivery-test', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../bin/chat-mcp.js', import.meta.url)), config],
        stderr: 'ignore',
      }),
    );
    const invoke = async (name, args) => {
      const value = await client.callTool({ name, arguments: args });
      assert(!value.isError);
      assert.equal(value.content.length, 1);
      assert(!value.content[0].text.includes('"receipt"'));
      return passage({ wire: value.content[0].text });
    };
    const list = await client.listTools();
    assert(!list.tools.some((t) => t.name === 'edit_lines'));
    const initial = await invoke('read_file', { file, line: 1, lines: 8, fullHash: true });
    assert.equal(initial.hash, revision);
    const moved = await invoke('project_context', { query: 'measurement' });
    assert.deepEqual(moved.priorLines, [[4, 8]]);
    assert.equal(moved.base, initial.base);
    assert.equal(moved.text, rows.slice(8, 11).join('\n'));
    const replay = await invoke('project_context', { windows: [{ file, line: 4, lines: 8 }] });
    assert.equal(replay.text, rows.slice(3, 11).join('\n'));
  } finally {
    await client?.close();
    await bridge?.close();
    await ws?.close();
    await snap?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test('moving windows reconstruct exactly across repeated, blank, Unicode and JSON-looking lines', () => {
  const w = new ManagedSourceWire(),
    acknowledged = [],
    delivered = new Map();
  const lines = Array.from(
    { length: 80 },
    (_, i) =>
      [
        '',
        '{"base":"source text, not a transport header"}',
        'const label = "北 🌙";',
        '  '.repeat(20),
        '   return record.applyNextMeasurement(preciseBoundary, expectedBearing);',
      ][i % 5],
  );
  const version = hash(lines.join('\n'));
  let seed = 1729;
  const pick = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  for (let i = 0; i < 250; i++) {
    const first = 1 + pick(62),
      last = first + pick(16),
      original = lines.slice(first - 1, last);
    const result = lookup(
      w,
      { file, hash: version, first, last, text: original.join('\n') },
      acknowledged,
    );
    const value = passage(result);
    const prior = value.priorLines || (value.alreadyShown ? [[first, last]] : []);
    const novel = value.text === undefined ? [] : value.text.split('\n');
    for (let line = first; line <= last; line++) {
      if (prior.some(([a, b]) => line >= a && line <= b))
        assert.equal(delivered.get(line), original[line - first]);
      else {
        const text = novel.shift();
        assert.equal(text, original[line - first]);
        delivered.set(line, text);
      }
    }
    assert.equal(novel.length, 0);
    if (result.receipt && i % 7) {
      acknowledged.push(result.receipt);
      if (acknowledged.length > 4) acknowledged.shift();
    }
    assert(w.deliveries.size <= 8);
  }
});
test('folder pages preserve path order, literal names, counts and continuation', () => {
  const w = new ManagedSourceWire(),
    directory = 'packages/telemetry/production/readings/';
  const files = Array.from(
    { length: 12 },
    (_, i) => directory + (i === 3 ? '目录 [x]' : 'reading-' + i),
  );
  const src = ['README', ...files, 'z.js'];
  const page = JSON.parse(
    w.present('list_files', { files: src, total: 80, nextOffset: 42 }, {}, w.begin(), [], 0).wire,
  );
  assert.deepEqual(
    page.paths.flatMap((p) => (typeof p === 'string' ? [p] : p.names.map((n) => p.directory + n))),
    src,
  );
  assert.equal(page.total, 80);
  assert.equal(page.nextOffset, 42);
  const entries = [{ module: directory + 'nested', files: 3 }, ...files.map((file) => ({ file }))];
  const nav = JSON.parse(
    w.present(
      'project_context',
      { entries, nextOffset: 36 },
      { module: directory.slice(0, -1) },
      w.begin(),
      [],
      0,
    ).wire,
  );
  assert.equal(nav.directory, directory);
  assert.deepEqual(nav.modulesWithFileCounts, [['nested', 3]]);
  assert.deepEqual(
    nav.files.map((n) => directory + n),
    files,
  );
  assert.equal(nav.nextOffset, 36);
});
