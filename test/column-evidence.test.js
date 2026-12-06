import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { maskedText } from '../lib/security/credentials.js';
import { buildSelection } from '../lib/coding/selection.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { citedSource } from '../lib/coding/source-witnesses.js';
import { distinctAnchors, packSource } from '../lib/coding/evidence-budget.js';
import { readRange, formatHandoff, requestDelivery } from '../lib/coding/packet-mcp.js';
import { linesOf } from '../lib/coding/files.js';
import { fitUtf8, splitCharacter } from '../lib/coding/source-windows.js';

async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-columns-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(root, file), text);
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  return { id: 'column-fixture', snapshot, targets: [] };
}
const markers = ['reserveRoom', 'cancelHold'];
const hidden = 'GAP_NOT_SHOWN';
const lead = '<main>' + '🌱'.repeat(6800);
const row =
  lead +
  '<button data-action="reserveRoom">Book</button>' +
  'x'.repeat(14000) +
  hidden +
  '界'.repeat(6900) +
  '<button data-action="cancelHold">Book</button>' +
  'z'.repeat(2200) +
  '</main>';
const at = (value, mark) => value.indexOf(mark) + 1;
function group(file, columns) {
  return {
    kind: 'group',
    items: columns.map((column, i) => ({
      label: 'Item ' + (i + 1),
      selection: { kind: 'source', file, line: 1, column },
    })),
  };
}
test('the prepared request includes both precise locations within each budget and grants only the source actually shown', async (t) => {
  const file = 'controls.html',
    p = await project(t, { [file]: row }),
    cols = markers.map((m) => at(row, m));
  const briefs = new ProjectBriefs(p);
  t.after(() => briefs.close());
  const selection = group(file, cols);
  for (const budget of ['auto', 4096, 12288, 32768]) {
    const packet = await briefs.prepare({ task: 'Explain these two controls.', selection, budget });
    assert.equal(packet.metrics.bytes, Buffer.byteLength(packet.content));
    assert.ok(packet.metrics.bytes <= packet.budget);
    assert.equal(packet.metrics.partialLines, 1);
    assert.equal(packet.metrics.lines, 0);
    assert.equal(packet.inlineFragments.length, 2);
    assert.deepEqual(packet.inlineRanges, []);
    assert.equal(requestDelivery(packet, 'Explain the controls', true), 'mcp');
    const message = formatHandoff(packet, 'Explain these two controls.', 'chat');
    for (const mark of markers) assert.ok(message.includes(mark));
    assert.ok(!message.includes(hidden));
    for (const f of packet.inlineFragments) {
      assert.equal(f.hash, p.snapshot.files.get(f.file).hash);
      assert.ok(f.column <= f.focusColumn && f.focusColumn < f.endColumn);
      assert.ok(
        packet.content.includes(
          f.line +
            ':' +
            f.column +
            '..' +
            f.endColumn +
            ' | ' +
            row.slice(f.column - 1, f.endColumn - 1) +
            '\n',
        ),
      );
      assert.ok(!splitCharacter(row, f.column - 1) && !splitCharacter(row, f.endColumn - 1));
    }
  }
  const packet = buildSelection(p, selection, 4096, 'direct'),
    ctl = new AbortController();
  const desk = new ChatWorkspace({ project: p, signal: ctl.signal });
  t.after(async () => {
    ctl.abort();
    await desk.close();
  });
  desk.prime(packet.inlineRanges, packet.inlineFragments);
  const gap = at(row, hidden),
    proofs = [];
  assert.equal(desk.witnesses.variants(file, 1, gap).variants.length, 0);
  for (const [i, column] of cols.entries()) {
    const links = desk.witnesses.citations(file + ':1:' + column, proofs);
    assert.equal(links.length, 1);
    const ref = citedSource({ sourceProofs: proofs }, p.snapshot, {
      file,
      line: 1,
      citation: links[0].citation,
    });
    assert.equal(ref.column, column);
    const historical = citedSource(
      { sourceProofs: proofs },
      { files: new Map() },
      { file, line: 1, citation: links[0].citation },
    );
    assert.ok(historical.variants[0].lines[0].text.includes(markers[i]));
    assert.ok(!historical.variants[0].lines[0].text.includes(hidden));
  }
  const generic = desk.witnesses.citations(file + ':1', proofs)[0];
  const alternatives = citedSource({ sourceProofs: proofs }, p.snapshot, {
    file,
    line: 1,
    citation: generic.citation,
  });
  assert.equal(alternatives.kind, 'excerpt');
  assert.equal(alternatives.current, true);
  assert.equal(alternatives.variants[0].positions, 2);
  assert.deepEqual(
    alternatives.variants[0].lines.map((r) => r.point),
    cols,
  );
  assert.ok(markers.every((m) => alternatives.variants[0].lines.some((r) => r.text.includes(m))));
  await assert.rejects(
    desk.invoke('edit_lines', {
      file,
      base: 'selection',
      edits: [{ first: 1, last: 1, lines: ['replacement'] }],
    }),
    /complete lines/,
  );
  assert.equal(await readFile(path.join(p.snapshot.origin, file), 'utf8'), row);
  let cursor = { line: 1, column: 1 },
    pageCount = 0;
  do {
    const res = await desk.invoke('read_file', { file, lines: 1, ...cursor });
    assert.ok(Buffer.byteLength(res.text) <= 24000);
    cursor = res.next;
    assert.ok(++pageCount < 10);
  } while (cursor);
  const plan = desk.reads.plan(file, 'selection', [{ first: 1, last: 1, lines: ['replacement'] }], {
    hash: p.snapshot.files.get(file).hash,
    text: row,
  });
  assert.equal(plan.text, 'replacement');
});

test('coverage matches the disclosed positions, including duplicates, unlocated errors, and several observations per physical line', () => {
  const data = Array.from({ length: 18000 }, (_, i) =>
    i % 11 === 0 ? '🌿' : i % 7 === 0 ? '界' : 'a',
  ).join('');
  const docs = new Map([['hot.sql', { lines: [data] }]]);
  const original = Array.from({ length: 48 }, (_, i) => ({
    file: 'hot.sql',
    anchor: 1,
    column: 90 + i * 340,
    trace: 'step' + i,
    member: i,
    layer: i % 2 ? 'database' : 'server',
    tier: i % 4,
    terminal: i % 3 === 0,
  }));
  original.push(
    { ...original[1], trace: 'same-position', terminal: true },
    { ...original[2], column: original[2].column + 2, trace: 'adjacent', terminal: true },
    { file: 'hot.sql', anchor: 1, trace: 'line-only', layer: 'server', tier: 1, terminal: true },
  );
  const anchors = distinctAnchors(original, 384, () => {});
  const ledger = [
    { file: 'hot.sql', hash: 'h', first: 1, last: 1, anchors: [1], depth: 0, reasons: ['Recorded'] },
  ];
  for (const budget of [256, 512, 1024, 2048, 4096, 8192, 12288, 32768]) {
    const packet = packSource(ledger, docs, anchors, 'Chosen controls', budget, true, original);
    assert.ok(Buffer.byteLength(packet.content) <= budget);
    assert.equal(packet.content.isWellFormed(), true);
    const full = packet.inlineRanges.length > 0,
      windows = packet.inlineFragments;
    for (let i = 1; i < windows.length; i++) assert.ok(windows[i - 1].endColumn < windows[i].column);
    const visible = original.filter(
      (o) => full || windows.some((w) => o.column >= w.column && o.column < w.endColumn),
    );
    assert.equal(packet.evidence.inlineTraces, new Set(visible.map((s) => s.trace)).size);
    assert.equal(
      packet.evidence.inlineFailureSites,
      new Set(visible.filter((s) => s.terminal).map((s) => s.column ?? 0)).size,
    );
    assert.equal(
      packet.evidence.verifiedFailureSites,
      new Set(original.filter((s) => s.terminal).map((s) => s.column ?? 0)).size,
    );
    assert.equal(packet.evidence.sourceBackedTraces, new Set(original.map((s) => s.trace)).size);
    if (budget === 256) assert.ok(!full && visible.length > 0 && visible.length < original.length);
    if (budget === 32768) assert.ok(full);
  }
});

test('source pages reconstruct redacted Unicode text over actual MCP, check every continuation, and preserve small legacy reads', async (t) => {
  const fake = 'sk-' + 'g'.repeat(44),
    file = 'captions.txt';
  const long = '🪐é界'.repeat(4100) + ' ' + fake + ' ' + 'Å👩'.repeat(1900);
  const source = '\uFEFFfirst\r\n' + long + '\u2028end\r';
  const p = await project(t, { [file]: source }),
    dir = p.snapshot.parent;
  const packet = buildSelection(p, { kind: 'source', file, line: 2, column: 3 }, 4096, 'direct');
  await writeFile(
    path.join(dir, packet.id + '.json'),
    JSON.stringify({ root: p.snapshot.origin, packet, task: 'Read the caption.' }),
  );
  const client = new Client({ name: 'source-page-test', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../bin/selection-mcp.js', import.meta.url)), dir],
      stderr: 'pipe',
    }),
  );
  const base = { revision: packet.id, file };
  const invoke = (a) =>
    client.callTool({ name: 'read_selection_source', arguments: { ...base, ...a } });
  const normalized = linesOf(maskedText(source));
  let cursor = { first: 1, last: 4, maxBytes: 1500 },
    pages = 0,
    firstNext;
  const output = new Map();
  do {
    const response = await invoke(cursor);
    assert.ok(!response.isError);
    const content = response.content[0].text;
    assert.ok(Buffer.byteLength(content) <= 1500 && content.isWellFormed() && !content.includes(fake));
    for (const part of content.split('\n').slice(1)) {
      const m = /^(\d+)(?::(\d+)\.\.(\d+))? \| (.*)$/u.exec(part);
      if (!m) continue;
      const line = +m[1],
        text = output.get(line) ?? '',
        start = Number(m[2] ?? 1) - 1;
      assert.equal(start, text.length);
      if (m[3]) assert.equal(+m[3] - 1, start + m[4].length);
      output.set(line, text + m[4]);
    }
    const next = response.structuredContent.next;
    if (next)
      assert.ok(
        next.first > cursor.first ||
          (next.first === cursor.first && next.column > (cursor.column ?? 1)),
      );
    firstNext ??= next;
    cursor = next;
    assert.ok(++pages < 80);
  } while (cursor);
  assert.deepEqual([...output.values()], normalized);
  assert.ok(pages > 2);
  assert.equal(readRange(dir, { ...base, first: 1, last: 1 }), file + '\n1 | first');
  const single = await invoke({ first: 2, last: 2, column: 1, endColumn: 3 });
  assert.equal(single.content[0].text, file + '\n2:1..3 | 🪐');
  for (const bad of [
    { first: 2, last: 2, column: 2 },
    { first: 2, last: 2, endColumn: 2 },
    { first: 2, last: 2, column: 11, endColumn: 3 },
    { first: 1, last: 5 },
    { first: 2, last: 2, column: long.length + 2 },
  ])
    assert.equal((await invoke(bad)).isError, true);
  await writeFile(path.join(p.snapshot.origin, file), 'different source');
  assert.equal((await invoke(firstNext)).isError, true);
});
test('UTF-8 windows never split a scalar and use every affordable whole character in either direction', () => {
  for (const text of ['', 'abé界', '🌱x💧y', 'a👩‍🚀e\u0301z', '𐍈🧪界a'.repeat(4)]) {
    const cuts = [0];
    for (const c of text) cuts.push(cuts.at(-1) + c.length);
    for (const from of cuts)
      for (const bound of cuts)
        for (let budget = 0; budget <= 16; budget++) {
          const affordable = cuts.filter(
            (at) =>
              at >= Math.min(from, bound) &&
              at <= Math.max(from, bound) &&
              Buffer.byteLength(text.slice(Math.min(at, from), Math.max(at, from))) <= budget,
          );
          assert.equal(
            fitUtf8(text, from, bound, budget),
            bound >= from ? affordable.at(-1) : affordable[0],
          );
        }
  }
});

test('all selected disjoint excerpts stay citable while routine reads rotate on the same line', async (t) => {
  const file = 'settings.json',
    text = JSON.stringify(
      Array.from({ length: 24 }, (_, i) => 'marker-' + String(i).padStart(2, '0') + 'x'.repeat(2600)),
    );
  const p = await project(t, { [file]: text }),
    cols = Array.from(
      { length: 24 },
      (_, i) => text.indexOf('marker-' + String(i).padStart(2, '0')) + 1,
    );
  const packet = buildSelection(p, group(file, cols), 32768, 'direct');
  const ctl = new AbortController(),
    desk = new ChatWorkspace({ project: p, signal: ctl.signal });
  t.after(async () => {
    ctl.abort();
    await desk.close();
  });
  desk.prime(packet.inlineRanges, packet.inlineFragments);
  const hash = p.snapshot.files.get(file).hash;
  for (const col of cols)
    desk.witnesses.show(file, hash, { line: 1, column: col + 1200, text: 'x', endsLine: false });
  for (const col of cols) assert.equal(desk.witnesses.variants(file, 1, col).variants.length, 1);
  assert.ok(desk.witnesses.bytes <= desk.witnesses.limit);
  assert.equal(desk.witnesses.variants(file, 1, cols[0] + 1500).variants.length, 0);
});

test('an explicit authored column survives language-specific declaration analysis and direct source fallback', async (t) => {
  const pad = 'x'.repeat(6500),
    gap = 'y'.repeat(6500),
    rows = {
      'site.html':
        '<main><!--' + pad + '--><button id="confirmRequest">Confirm</button><!--' + gap + '--></main>',
      'style.css': '.before{--a:"' + pad + '"}.confirmRequest{color:navy}.after{--b:"' + gap + '"}',
      'handler.ts':
        'const a="' +
        pad +
        '"; export function confirmRequest(n:number){return n+1;} const b="' +
        gap +
        '";',
      'screen.js':
        'const a="' + pad + '"; function confirmRequest(){return true;} const b="' + gap + '";',
      'screen.py': 'a="' + pad + '"; confirmRequest = lambda: True; b="' + gap + '"',
      'mail.php': '<?php $a="' + pad + '";function confirmRequest(){return true;}$b="' + gap + '";',
      'app.cpp':
        'static const char *a="' +
        pad +
        '"; bool confirmRequest(){return true;} static const char *b="' +
        gap +
        '";',
      'client.rs':
        'const A:&str="' + pad + '"; fn confirmRequest()->bool{true} const B:&str="' + gap + '";',
      'client.go':
        'package main; const a="' +
        pad +
        '"; func confirmRequest() bool{return true}; const b="' +
        gap +
        '";',
      'Main.java':
        'class Main{String a="' +
        pad +
        '"; boolean confirmRequest(){return true;} String b="' +
        gap +
        '";}',
      'db.sql': '/*' + pad + '*/ SELECT confirmRequest FROM bookings; /*' + gap + '*/',
    };
  const p = await project(t, rows),
    desk = new ProjectBriefs(p);
  t.after(() => desk.close());
  for (const [file, text] of Object.entries(rows)) {
    const c = at(text, 'confirmRequest');
    const packet = await desk.prepare({
      task: 'Explain this part.',
      selection: { kind: 'source', file, line: 1, column: c },
      scope: 'direct',
      budget: 4096,
    });
    assert.ok(packet.content.includes('confirmRequest'), file);
    assert.equal(packet.inlineFragments.length, 1, file);
    assert.ok(packet.inlineFragments[0].column <= c && packet.inlineFragments[0].endColumn > c, file);
    assert.ok(packet.metrics.bytes <= 4096 && !packet.content.includes('x'.repeat(1024)), file);
  }
});
