import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ProjectBriefs, packetNavigator } from '../lib/coding/task-briefs.js';
import { openChatBridge } from '../lib/coding/chat-tools.js';
import { LineReads, TextLines } from '../lib/coding/line-edits.js';
import { locateSourceAnchor } from '../lib/coding/source-windows.js';
import { ManagedSourceWire } from '../lib/coding/source-wire.js';
import { ProposalPrivacy } from '../lib/security/proposal-privacy.js';

const digest = (s) => createHash('sha256').update(s).digest('hex');
const source = (text) => ({ hash: digest(text), text });
function decodeSection(wire) {
  const ix = wire.indexOf('\n');
  return ix < 0 ? JSON.parse(wire) : { ...JSON.parse(wire.slice(0, ix)), text: wire.slice(ix + 1) };
}
test('literal windows use absolute Unicode coordinates and include the match on a long first line', () => {
  const reads = new LineReads(),
    src = source(
      '\uFEFFintro\r\n' + '星🌙'.repeat(3500) + 'a.*[b] ' + '·'.repeat(1200) + '\u2028next\rfinal',
    );
  const got = reads.readAtText('map.js', src, 'a.*[b]', 2, 3000);
  assert.equal(got.first, 2);
  assert.equal(got.matchColumn, 10501);
  assert(got.column > 1);
  assert.equal(
    got.text.slice(got.matchColumn - got.column, got.matchColumn - got.column + 6),
    'a.*[b]',
  );
  assert(got.text.isWellFormed());
  assert(Buffer.byteLength(got.text) <= 3000);
  assert.deepEqual(reads.readAtText('map.js', src, 'FINAL', 1, 3000), {
    file: 'map.js',
    status: 'not_found',
  });
  assert.equal(reads.readAtText('map.js', src, 'final', 1, 3000).first, 4);
  assert.equal(reads.readAtText('map.js', src, 'missing\nline', 1, 3000).status, 'not_found');
  for (const input of [
    '',
    ' \t',
    '\nstarts',
    'ends\r',
    '1\n2\n3\n4\n5',
    '\ud800',
    '\0',
    'a'.repeat(241),
  ])
    assert.throws(() => reads.readAtText('map.js', src, input, 1, 3000));
});
test('adjacent lines distinguish duplicate starts, honor real boundaries and preserve the complete literal under clipping', () => {
  const reads = new LineReads();
  const src = source(
    'call({\r\n  label: "first",\r\n});\n' + '界'.repeat(4000) + 'call({\u2028  label: "second",\r});',
  );
  assert.equal(reads.readAtText('ui.ts', src, 'call({', 1, 3000).status, 'ambiguous');
  const match = reads.readAtText('ui.ts', src, 'call({\n  label: "second",\n})', 1, 3000);
  assert.equal(match.first, 4);
  assert.equal(match.matchColumn, 4001);
  assert.deepEqual(match.matchEnd, { line: 6, column: 3 });
  assert(match.text.includes('call({\n  label: "second",\n})'));
  assert(match.column > 1);
  assert(match.text.isWellFormed());
  assert.equal(
    reads.readAtText('ui.ts', src, 'call(\n  label: "second",', 2, 3000).status,
    'not_found',
  );
  assert.equal(
    reads.readAtText('ui.ts', src, 'call({\n label: "second",', 2, 3000).status,
    'not_found',
  );
  const dup = source('x aa\naa xx aa\ny\nx aa\naa xx aa\ny');
  assert.deepEqual(reads.readAtText('ui.ts', dup, 'aa\naa xx aa\ny', 3, 3000).candidates, [
    { line: 1, column: 3 },
    { line: 4, column: 3 },
  ]);
});
test('bounded locator agrees with an independent exhaustive normalized-string oracle', () => {
  const breaks = ['\n', '\r\n', '\r', '\u2028', '\u2029'],
    words = ['aa', 'aaa', ' 🌒', '字 ', 'return p', 'aa → aa', '█'];
  let next = 113;
  const pick = (n) => {
    next = (Math.imul(next, 1664525) + 1013904223) >>> 0;
    return next % n;
  };
  for (let run = 0; run < 220; run++) {
    const rows = Array.from({ length: 26 }, () => words[pick(words.length)]);
    const text = rows
        .map((s, i) => s + (i < rows.length - 1 ? breaks[pick(breaks.length)] : ''))
        .join(''),
      doc = new TextLines(text);
    const start = pick(21),
      n = 1 + pick(4),
      parts = rows.slice(start, start + n);
    const first = Array.from(parts[0]);
    parts[0] = first.slice(pick(first.length)).join('');
    const last = Array.from(parts.at(-1));
    parts[parts.length - 1] = last.slice(0, 1 + pick(last.length)).join('');
    if (run % 11 === 0) parts[0] += 'absent';
    const literal = parts.join('\n'),
      normal = rows.join('\n'),
      positions = [];
    for (let at = normal.indexOf(literal); at >= 0; at = normal.indexOf(literal, at + 1)) {
      const left = normal.slice(0, at).split('\n');
      positions.push({ line: left.length, column: left.at(-1).length + 1 });
    }
    const found = locateSourceAnchor(doc, doc.text, parts.join(breaks[pick(breaks.length)]));
    if (!positions.length) assert.equal(found.status, 'not_found');
    else if (positions.length === 1) {
      assert.deepEqual([found.line, found.column], [positions[0].line, positions[0].column]);
    } else {
      assert.deepEqual(found.candidates, positions.slice(0, 8));
      assert.equal(found.more, positions.length > 8);
    }
  }
});
test('overlapping and ambiguous matches return bounded locations, and concealment cannot be searched', () => {
  const reads = new LineReads({ privacy: new ProposalPrivacy() });
  const many = source('aaa\r\naaaaaaa\n' + ' aa'.repeat(12));
  const r = reads.readAtText('a.js', many, 'aa', 4, 3000);
  assert.equal(r.status, 'ambiguous');
  assert.equal(r.candidates.length, 8);
  assert(r.more);
  assert.deepEqual(r.candidates.slice(0, 2), [
    { line: 1, column: 1 },
    { line: 1, column: 2 },
  ]);
  assert(!('hash' in r) && !('text' in r));
  const secret = digest('anchored source privacy test fixture').slice(0, 30) + '████';
  const src = source('const password = "' + secret + '";\nconst publicMark = "████";');
  assert(!reads.privacy.observe(src.text, src.hash).includes(secret));
  assert.equal(reads.readAtText('a.js', src, secret, 1, 3000).status, 'not_found');
  const actual = reads.readAtText('a.js', src, '████', 1, 3000);
  assert.equal(actual.first, 2);
  assert(!actual.text.includes(secret));
  const pub = reads.readAtText('a.js', src, 'const password', 1, 3000);
  assert(!pub.text.includes(secret));
  assert(pub.text.includes('█'));
});
test('same-file headers are local to an explicit reply and each window replays its actual text', () => {
  const book = new ManagedSourceWire(),
    hash = digest('constant');
  const row = (file, first) => ({
    file,
    hash,
    first,
    last: first,
    column: 1,
    totalLines: 16,
    next: { line: first + 1, column: 1 },
    text: 'row ' + first,
  });
  const value = { sources: [row('a.js', 2), row('b.js', 2), row('a.js', 4)] };
  const args = {
    windows: [
      { file: 'a.js', line: 2 },
      { file: 'b.js', line: 2 },
      { file: 'a.js', line: 4 },
    ],
  };
  const present = (version) =>
    book
      .present('project_context', value, args, book.begin(), [], 0, version)
      .wire.split('\n\n')
      .map(decodeSection);
  const modern = present(4);
  assert.equal(modern[0].file, 'a.js');
  assert.equal(modern[1].file, 'b.js');
  assert.equal(modern[2].sameFileAs, 1);
  assert(!Object.hasOwn(modern[2], 'totalLines'));
  assert.equal(modern[2].nextLine, 5);
  assert.equal(modern[2].text, 'row 4');
  assert.equal(present(3)[2].file, 'a.js');
});
test('outline references require a complete, acknowledged, identical page and never renew themselves', () => {
  const context = new ManagedSourceWire(),
    file = 'src/formatter.ts',
    hash = digest(file);
  const result = {
    sources: [],
    outline: {
      file,
      hash,
      symbols: Array.from({ length: 12 }, (_, i) => ({
        name: 'formatMeasurement' + i,
        line: 1 + 8 * i,
      })),
      nextOffset: 12,
    },
  };
  const ask = (args, seen = [], privacy = 0, data = result) =>
    context.present('project_context', data, args, context.begin(), seen, privacy, 4);
  const args = { file, query: 'format' },
    initial = ask(args),
    value = (r) => JSON.parse(r.wire).outline;
  assert(value(initial).symbolsByLine);
  assert(initial.receipt);
  const miss = ask(args);
  assert(!('symbolsAlreadyShownAt' in value(miss)));
  const same = ask(args, [initial.receipt]);
  assert.equal(value(same).symbolsAlreadyShownAt, 0);
  assert(!same.receipt);
  assert(!('symbolsAlreadyShownAt' in value(ask({ file }, [initial.receipt]))));
  assert(!('symbolsAlreadyShownAt' in value(ask({ ...args, offset: 1 }, [initial.receipt]))));
  const again = ask(args);
  const changed = {
    ...result,
    outline: { ...result.outline, symbols: result.outline.symbols.slice(1) },
  };
  assert(!('symbolsAlreadyShownAt' in value(ask(args, [again.receipt], 0, changed))));
  assert(!('symbolsAlreadyShownAt' in value(ask(args, [again.receipt], 1))));
  const last = ask(args, [], 1);
  for (let i = 0; i < 5; i++) context.begin();
  assert(!('symbolsAlreadyShownAt' in value(ask(args, [last.receipt], 1))));
});
async function withProject(run) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-anchors-')),
    root = path.join(tmp, 'source');
  let snapshot, briefs;
  const close = [];
  try {
    await fs.mkdir(root);
    const put = (f, s) => fs.writeFile(path.join(root, f), s);
    await put(
      'a.ts',
      'const header = 1;\nfunction calculate() {\n  return 2;\n}\nconst marker = header;\n',
    );
    await put('b.ts', '// data\nexport function display() {\n return 4;\n}\n');
    await put('hidden.ts', 'const undisclosed = 4;');
    await put('.tracecodeignore', 'hidden.ts');
    snapshot = await snapshotProject(root);
    const project = { id: 'anchor-transport', snapshot };
    briefs = new ProjectBriefs(project);
    const make = async (readOnly = false, selection) => {
      const packet = await briefs.prepare({
        task: 'Inspect calculate and display',
        ...(selection && { selection, scope: 'direct' }),
      });
      const ws = new ChatWorkspace({
        project,
        navigate: packetNavigator(packet),
        readOnly,
        task: 'Inspect calculate and display',
      });
      const bridge = await openChatBridge(ws, ws.signal);
      close.push(
        () => ws.close(),
        () => bridge.close(),
      );
      async function call(tool, args, wire = 4) {
        const res = await fetch(bridge.url, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + bridge.key },
          body: JSON.stringify({ tool, args, wire }),
        });
        return res.json();
      }
      return { ws, bridge, call };
    };
    await run({ root, tmp, put, make, snapshot });
  } finally {
    for (const closer of close.reverse()) await closer();
    await briefs?.close();
    await snapshot?.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
test('mixed file windows, scope revocation, failed batches, current revisions and line edits use the normal broker', async () =>
  withProject(async ({ make, put, snapshot }) => {
    const { call, ws } = await make();
    const get = (windows, wire = 4) => call('project_context', { windows }, wire);
    const anchor = { file: 'a.ts', line: 'function calculate', lines: 2 };
    const bad = await get([anchor, { file: 'b.ts', line: '\n' }]);
    assert(bad.error);
    assert.equal(ws.reads.basis('a.ts', snapshot.files.get('a.ts').hash), undefined);
    for (const version of [1, 2, 3]) assert((await get([anchor], version)).error);
    const chosen = await get([anchor, { file: 'b.ts', line: 2, lines: 2 }]);
    const [a, b] = chosen.wire.split('\n\n').map(decodeSection);
    assert.equal(a.text, 'function calculate() {\n  return 2;');
    assert.equal(a.matchColumn, 1);
    assert.equal(a.nextLine, 4);
    assert.equal(b.text, 'export function display() {\n return 4;');
    assert(!ws.search, 'Known files must not allocate a repository literal search view');
    const ambiguous = decodeSection((await get([{ ...anchor, line: 'const' }])).wire);
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(ambiguous.more, false);
    assert.equal(
      decodeSection((await get([{ ...anchor, line: 'missing string' }])).wire).status,
      'not_found',
    );
    const edit = (first, lines, base = a.base) =>
      call('edit_lines', { file: 'a.ts', base, edits: [{ first, last: first, lines }] });
    assert.match((await edit(5, ['unseen'])).error, /Read the complete/);
    assert.equal(JSON.parse((await edit(3, ['  return 8;'])).wire).saved, true);
    const newer = decodeSection((await get([anchor])).wire);
    assert.notEqual(newer.base, a.base);
    assert.match(newer.text, /return 8/);
    assert((await get([{ file: 'hidden.ts', line: 'undisclosed' }])).error);
    const direct = await make(true, {
      kind: 'file',
      file: 'a.ts',
      captureHash: snapshot.files.get('a.ts').hash,
    });
    assert(
      (await direct.call('project_context', { windows: [{ file: 'b.ts', line: 'display' }] })).error,
    );
    const ro = await make(true),
      read = decodeSection((await ro.call('read_file', { file: 'b.ts', line: 2, lines: 1 })).wire);
    assert.match(
      (
        await ro.call('edit_lines', {
          file: 'b.ts',
          base: read.base,
          edits: [{ first: 2, last: 2, lines: ['changed'] }],
        })
      ).error,
      /reading and answering/,
    );
    await put('.tracecodeignore', 'hidden.ts\nb.ts');
    assert((await get([{ file: 'b.ts', line: 'display' }])).error);
  }));
test('a real managed MCP client locates text and round-trips compact search matches through guarded replacement', async () =>
  withProject(async ({ tmp, make, root }) => {
    const { bridge, call } = await make(),
      config = path.join(tmp, 'bridge.json');
    await fs.writeFile(
      config,
      JSON.stringify({
        url: bridge.url,
        key: bridge.key,
        wire: 4,
        readOnly: false,
        largeProject: true,
      }),
      { mode: 0o600 },
    );
    const client = new Client({ name: 'anchor-test', version: '1' });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [fileURLToPath(new URL('../bin/chat-mcp.js', import.meta.url)), config],
          stderr: 'ignore',
        }),
      );
      const tool = async (name, args) => {
        const r = await client.callTool({ name, arguments: args });
        assert(!r.isError, JSON.stringify(r));
        return r.content[0].text;
      };
      const found = decodeSection(
        await tool('project_context', {
          windows: [{ file: 'b.ts', line: 'export function display', lines: 2 }],
        }),
      );
      assert.equal(found.first, 2);
      assert.equal(found.matchColumn, 1);
      const hit = JSON.parse(await tool('search_project', { text: 'return 4;', path: 'b.ts' }));
      const token = hit.columns ? hit.matches[0][hit.columns.indexOf('match')] : hit.matches[0].match;
      assert.match(token, /^m[A-Za-z0-9_-]{16}$/);
      assert((await call('replace_match', { match: token, text: 'return 7;' }, 3)).error);
      assert((await call('replace_match', { match: 'm' + 'A'.repeat(16), text: 'return 7;' })).error);
      const edit = JSON.parse(await tool('replace_match', { match: token, text: 'return 7;' }));
      assert(edit.saved);
      const again = JSON.parse(await tool('replace_match', { match: token, text: 'return 7;' }));
      assert(again.saved);
      assert.match(await fs.readFile(path.join(root, 'b.ts'), 'utf8'), /return 7;/);
    } finally {
      await client.close();
    }
  }));
