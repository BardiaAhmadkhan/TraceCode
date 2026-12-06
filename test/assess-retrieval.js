import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-literal-assessment-'));
const ctl = new AbortController();
const desk = new ChatWorkspace({ project: { snapshot: { origin: root } }, signal: ctl.signal });
async function collect(text, filter) {
  const hits = [],
    stats = { examined: 0, pruned: 0, read: 0, bytesRead: 0 };
  let offset = 0,
    pages = 0;
  do {
    const r = await desk.invoke('search_project', { text, path: filter, offset });
    for (const k of Object.keys(stats)) stats[k] += r.coverage[k];
    hits.push(...r.matches);
    offset = r.nextOffset;
    pages++;
    assert.ok(pages < 1000);
  } while (offset !== null);
  return { hits, stats, pages };
}
try {
  const corpus = new Map();
  const word = 'orbitCaption';
  corpus.set(
    'features.ts',
    Array.from(
      { length: 123 },
      (_, i) => (i === 84 ? 'x'.repeat(620) + ' ' : '') + 'const ' + word + i + ' = "Saved";',
    ).join('\r\n'),
  );
  corpus.set('long.ts', 'x'.repeat(620) + ' ' + word + 'Long');
  corpus.set('help.txt', 'Find the requested label elsewhere.');
  for (let i = 0; i < 48; i++)
    corpus.set('module-' + i + '.txt', ('Module ' + i + ' local data in this package.\n').repeat(40));
  for (const [file, text] of corpus) await writeFile(path.join(root, file), text);
  function oracle(needle) {
    const expected = [];
    for (const file of [...corpus.keys()].sort()) {
      const source = corpus.get(file).replaceAll('\r\n', '\n');
      for (let at = 0; at <= source.length - needle.length; at++) {
        if (!source.startsWith(needle, at)) continue;
        const previous = source.slice(0, at).split('\n');
        expected.push([file, previous.length, previous.at(-1).length + 1]);
      }
    }
    return expected;
  }
  const first = await collect(word),
    keys = (r) => r.hits.map((h) => [h.file, h.line, h.column]);
  assert.deepEqual(keys(first), oracle(word));
  assert.equal(first.hits.length, 124);
  assert.ok(first.hits.every((h) => h.text.includes(word)));
  const needle = 'Saved";\nconst ' + word,
    multiple = await collect(needle);
  assert.deepEqual(keys(multiple), oracle(needle));
  const absent = await collect('galaxyUnseen'),
    rare = await collect('local data in this package.\nModule 5 local');
  assert.deepEqual(keys(absent), []);
  assert.deepEqual(keys(rare), oracle('local data in this package.\nModule 5 local'));
  assert.ok(absent.stats.pruned >= 48);
  assert.equal(absent.stats.read, 0);
  const dense = await desk.invoke('search_project', { text: 'x', path: 'long.ts' });
  const repeated = dense.matches.map((hit) => {
    const { contextFrom, ...row } = hit;
    if (!contextFrom) return row;
    const anchor = dense.matches[contextFrom - 1];
    return {
      ...row,
      excerptColumn: anchor.excerptColumn,
      text: anchor.text,
      endsLine: anchor.endsLine,
    };
  });
  const repeatedBytes = Buffer.byteLength(JSON.stringify(repeated)),
    sharedBytes = Buffer.byteLength(JSON.stringify(dense.matches));
  assert.equal(dense.matches.length, 40);
  assert.ok(sharedBytes < repeatedBytes);
  console.log(
    JSON.stringify(
      {
        fixtureFiles: corpus.size,
        densePageOccurrences: 40,
        denseRepeatedBytes: repeatedBytes,
        denseSharedBytes: sharedBytes,
        occurrences: first.hits.length,
        pages: first.pages,
        visibleOccurrences: first.hits.filter((h) => h.text.includes(word)).length,
        crossLineOccurrences: multiple.hits.length,
        coldWorkerFileReads: first.stats.read,
        warmAbsentReads: absent.stats.read,
        warmAbsentExcluded: absent.stats.pruned,
        warmRareFileReads: rare.stats.read,
        warmRareExcluded: rare.stats.pruned,
        warmRareOccurrences: rare.hits.length,
      },
      null,
      2,
    ),
  );
} finally {
  ctl.abort();
  await desk.close();
  await rm(root, { recursive: true, force: true });
}
