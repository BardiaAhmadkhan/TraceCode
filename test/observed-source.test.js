import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, link, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { SourceWitnesses, citedSource } from '../lib/coding/source-witnesses.js';
import { matchPlan } from '../lib/coding/match-edit.js';
import { digest } from '../lib/coding/files.js';

async function setup(t, extra = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-observed-test-'));
  const ctl = new AbortController();
  const desk = new ChatWorkspace({
    project: { snapshot: { origin: root } },
    signal: ctl.signal,
    ...extra,
  });
  t.after(async () => {
    ctl.abort();
    await desk.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    desk,
    find: (text, offset, path) => desk.invoke('search_project', { text, offset, path }),
    put: (file, data) => writeFile(path.join(root, file), data),
    get: (file) => readFile(path.join(root, file), 'utf8'),
  };
}

test('overlapping and multiline matches stay on one revision across pages, even after external edits', async (t) => {
  const { desk, find, put } = await setup(t);
  await put('overlap.txt', 'a'.repeat(123) + '\r\n☀️orbit\r\nnext');
  const first = await find('aa');
  assert.equal(first.matches.length, 40);
  assert.equal(first.matches[1].contextFrom, 1);
  assert.equal(first.matches[1].text, 'aa');
  const oldView = [...desk.search.views.values()][0].snapshot.parent;
  await put('overlap.txt', 'aab');
  await put('added.txt', 'aaaa');
  const fresh = await find('aa');
  assert.equal(fresh.matches.length, 4);
  const second = await find('aa', first.nextOffset);
  assert.equal(second.matches[0].column, 41);
  assert.deepEqual(await find('aa', first.nextOffset), second);
  const all = [...first.matches, ...second.matches];
  let offset = second.nextOffset;
  while (offset !== null) {
    const next = await find('aa', offset);
    all.push(...next.matches);
    offset = next.nextOffset;
  }
  assert.deepEqual(
    all.map((x) => x.column),
    Array.from({ length: 122 }, (_, k) => k + 1),
  );
  await assert.rejects(find('ab', first.nextOffset), /different search/);
  await assert.rejects(desk.invoke('list_files', { offset: first.nextOffset }), /different search/);
  await put('added.txt', 'extra');
  await find('extra');
  await assert.rejects(find('aa', first.nextOffset), /earlier/);
  await assert.rejects(access(oldView));
  await put('breaks.txt', '\uFEFFmark\r\nx☀️orbit\u2028next\rlast');
  const m = (await find('orbit\r\nnext', undefined, 'breaks')).matches[0];
  assert.deepEqual([m.line, m.column, m.endLine, m.endColumn], [2, 4, 3, 5]);
  assert.ok(m.text.includes('orbit\nnext'));
});

test('search indexes eligible text, lists allowed binary names, releases copies, and enforces read-only turns', async (t) => {
  const { desk, root, find, put } = await setup(t, { readOnly: true });
  await put('ok.txt', 'public phrase');
  await put('.env', 'private phrase');
  await put('video.bin', Buffer.alloc(2 * 1024 * 1024 + 1));
  await put('bad.txt', Buffer.from([255, 112, 104, 114, 97, 115, 101]));
  await put('linked.txt', 'linked phrase');
  await link(path.join(root, 'linked.txt'), path.join(root, 'twin.txt'));
  const result = await find('phrase');
  assert.deepEqual(
    result.matches.map((m) => m.file),
    ['ok.txt'],
  );
  assert.deepEqual((await desk.invoke('list_files', {})).files, ['bad.txt', 'ok.txt', 'video.bin']);
  const view = [...desk.search.views.values()][0].snapshot;
  await assert.rejects(access(path.join(view.root, 'video.bin')));
  await assert.rejects(
    desk.invoke('replace_match', { match: result.matches[0].match, text: 'new' }),
    /reading and answering/,
  );
  await desk.close();
  await assert.rejects(access(view.parent));
});

test('precise replacements preserve bytes and unrelated same-line edits, are replay-safe and versioned once', async (t) => {
  const { desk, find, put, get } = await setup(t),
    file = 'labels.txt',
    tracked = [];
  desk.recordEdit = (event) => tracked.push(event);
  const original = '\uFEFFbefore\r\n👩‍🚀 state=ready | code=G4\u2028next\rfinal';
  await put(file, original);
  const hit = (await find('state=ready')).matches[0];
  const newer = original.replace('G4', 'B7');
  await put(file, newer);
  const a = { match: hit.match, text: 'state=visible' };
  const result = await desk.invoke('replace_match', a);
  assert.equal(result.alignment, 'characters');
  assert.ok(result.rebased);
  assert.equal(await get(file), newer.replace('state=ready', 'state=visible'));
  assert.equal((await desk.invoke('replace_match', a)).status, 'already_applied');
  assert.equal(tracked.length, 1);
  await assert.rejects(desk.invoke('replace_match', { ...a, text: 'more' }), /already edited/);
  const multi = (await find('next\nfinal')).matches[0];
  await desk.invoke('replace_match', { match: multi.match, text: 'one\ntwo' });
  assert.ok((await get(file)).endsWith('B7\u2028one\rtwo'));
  await put(file, original);
  const again = (await find('state=ready')).matches[0];
  assert.notEqual(again.match, hit.match);
  await desk.invoke('replace_match', { match: again.match, text: 'state=back' });
  assert.ok((await get(file)).includes('state=back'));
  const other = await setup(t);
  await assert.rejects(other.desk.invoke('replace_match', a), /current match/);
});

test('ambiguous changes return current choices, explicit approval rechecks the current bytes', async (t) => {
  let allow = false;
  const gate = {
    offer: () => ({ proposal: 'test-review', status: 'explanation_required' }),
    review: async () => allow,
  };
  const { desk, find, put, get } = await setup(t, { gate }),
    file = 'counts.txt';
  await put(file, 'aaaa');
  const h = (await find('a')).matches[1];
  await put(file, 'aaa');
  const conflict = await desk.invoke('replace_match', { match: h.match, text: 'b' });
  assert.equal(conflict.status, 'source_changed');
  assert.equal(conflict.candidates.length, 3);
  assert.equal(await get(file), 'aaa');
  const a = { match: conflict.candidates[0].match, text: 'B', requestPermission: true };
  const p = await desk.invoke('replace_match', a);
  assert.equal(p.status, 'explanation_required');
  assert.equal((await desk.invoke('explain_action', p)).status, 'declined');
  assert.equal(await get(file), 'aaa');
  const retry = await desk.invoke('replace_match', a);
  allow = true;
  await put(file, 'outside');
  await assert.rejects(desk.invoke('explain_action', retry), /changed|concurrent/i);
  assert.equal(await get(file), 'outside');
});

test('only entire disclosed rows authorize a line edit and both source revisions can be cited', async (t) => {
  const { desk, find, put, get } = await setup(t),
    file = 'notes.txt',
    initial = 'prefix\n' + 'x'.repeat(650) + 'Orbit ready\nfooter';
  await put(file, initial);
  const found = await find('Orbit ready'),
    hash = found.revisions[file],
    hit = found.matches[0];
  assert.ok(hit.excerptColumn > 1);
  await assert.rejects(
    desk.invoke('edit_lines', { file, base: hash, edits: [{ first: 2, last: 2, lines: ['lost'] }] }),
    /complete lines/,
  );
  await find('footer');
  await desk.invoke('edit_lines', {
    file,
    base: hash,
    edits: [{ first: 3, last: 3, lines: ['new footer'] }],
  });
  assert.equal(await get(file), initial.replace('footer', 'new footer'));
  await find('Orbit ready');
  const proofs = [],
    refs = desk.witnesses.citations(
      'Notes at notes.txt:2:651. Unseen notes.txt:2:2 and notes.txt:1.',
      proofs,
    );
  assert.equal(refs.length, 1);
  assert.equal(proofs[0].variants.length, 2);
  const r = citedSource(
    { sourceProofs: JSON.parse(JSON.stringify(proofs)) },
    { files: new Map() },
    { file, line: 2, citation: refs[0].citation },
  );
  assert.equal(r.kind, 'excerpt');
  assert.ok(r.variants.every((v) => v.lines.find((l) => l.line === 2)?.text.includes('Orbit ready')));
});

test('source evidence links obey code fences, observed columns, byte budgets and legacy history', () => {
  const seen = new SourceWitnesses({ rows: 8, bytes: 4096 }),
    file = 'src/naïve label.ts',
    hash = 'abc';
  seen.show(file, hash, { line: 3, column: 70, text: 'Orbit ready', endsLine: false });
  seen.show(file, hash, { line: 3, column: 82, text: 'tail', endsLine: true });
  const B = String.fromCharCode(96),
    proofs = [],
    ref = seen.citations(
      '[caption](<src/naïve label.ts:3:72>)\n' + B.repeat(3) + '\n' + file + ':3\n' + B.repeat(3),
      proofs,
    );
  assert.equal(ref.length, 1);
  assert.equal(seen.variants(file, 3, 81).variants.length, 0);
  assert.equal(
    citedSource(
      { sourceProofs: proofs },
      { files: new Map([[file, { hash }]]) },
      { file, line: 3, citation: ref[0].citation },
    ).kind,
    'capture',
  );
  assert.throws(() =>
    citedSource(
      { sourceProofs: [] },
      { files: new Map() },
      { file, line: 3, citation: ref[0].citation },
    ),
  );
  assert.deepEqual(
    citedSource(
      { sources: [{ file, hash, first: 2, last: 4 }] },
      { files: new Map([[file, { hash }]]) },
      { file, line: 3 },
    ),
    { file, line: 3 },
  );
  for (let i = 0; i < 100; i++) seen.show(file, hash, { line: 10 + i, text: 'q'.repeat(350) });
  assert.ok(seen.rows.size <= 8 && seen.bytes <= 4096);
});

// Enumerate every minimum insert/delete alignment independently of the production mapper.
function bestMaps(a, b) {
  const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1));
  for (let i = a.length; i >= 0; i--)
    for (let j = b.length; j >= 0; j--) {
      d[i][j] =
        i === a.length
          ? b.length - j
          : j === b.length
            ? a.length - i
            : Math.min(d[i + 1][j] + 1, d[i][j + 1] + 1, a[i] === b[j] ? d[i + 1][j + 1] : Infinity);
    }
  const targets = Array.from(a, () => new Set());
  const visited = new Set();
  function visit(i, j) {
    const key = i + ',' + j;
    if (visited.has(key)) return;
    visited.add(key);
    if (i < a.length && d[i][j] === 1 + d[i + 1][j]) {
      targets[i].add(-1);
      visit(i + 1, j);
    }
    if (j < b.length && d[i][j] === 1 + d[i][j + 1]) visit(i, j + 1);
    if (i < a.length && j < b.length && a[i] === b[j] && d[i][j] === d[i + 1][j + 1]) {
      targets[i].add(j);
      visit(i + 1, j + 1);
    }
  }
  visit(0, 0);
  return targets;
}
test('scalar relocation agrees with every optimal alignment across repeated short strings', () => {
  const words = [''];
  for (let i = 1; i < 32; i++)
    words.push(i.toString(2).slice(1).replaceAll('0', 'a').replaceAll('1', 'b'));
  for (const a of new Set(words))
    for (const b of new Set(words)) {
      if (a === b) continue;
      const targets = bestMaps(a, b);
      for (let at = 0; at < a.length; at++)
        for (let size = 1; size <= a.length - at; size++) {
          const span = targets.slice(at, at + size),
            mapped = [...span[0]][0];
          const forced = mapped >= 0 && span.every((s, i) => s.size === 1 && s.has(mapped + i));
          const p = matchPlan(
            { text: b, hash: digest(b) },
            { at, needle: a.slice(at, at + size), hash: digest(a) },
            'Z',
            { text: a, hash: digest(a) },
          );
          assert.equal(!p.conflict, forced, JSON.stringify({ a, b, at, size }));
          if (forced) assert.equal(p.text, b.slice(0, mapped) + 'Z' + b.slice(mapped + size));
        }
    }
});
