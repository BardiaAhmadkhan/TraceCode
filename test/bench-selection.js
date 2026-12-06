import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { buildSelection } from '../lib/coding/selection.js';

import { WorkingSources } from '../lib/coding/working-sources.js';
import { TaskSearch } from '../lib/coding/task-search.js';
const folder = await mkdtemp(path.join(os.tmpdir(), 'tracecode-context-bench-'));
let snapshot;
try {
  const sources = new Map([
    [
      'button.ts',
      "import {amount} from './billing.js';\nexport function checkout(){\n  return amount(3);\n}\n",
    ],
    [
      'billing.ts',
      "import {prices} from './prices.js';\nexport function amount(n:number){\n  return n*prices.standard;\n}\n",
    ],
    ['prices.ts', 'export const prices={standard:9};\n'],
  ]);
  for (let i = 0; i < 397; i++)
    sources.set(
      'module-' + i + '.ts',
      Array.from({ length: 200 }, (_, n) => 'export const field' + n + ' = ' + (n + i) + ';').join(
        '\n',
      ) + '\n',
    );
  for (const [file, text] of sources) await writeFile(path.join(folder, file), text);
  snapshot = await snapshotProject(folder);
  const start = performance.now(),
    packet = buildSelection(
      { id: 'bench', snapshot },
      { kind: 'source', file: 'button.ts', line: 3 },
      4096,
    );
  assert.equal(packet.metrics.files, 3);
  assert.equal(packet.metrics.projectFiles, 400);
  assert.ok(!packet.content.includes('field199'));
  assert.equal(packet.metrics.bytes, Buffer.byteLength(packet.content));
  const metrics = {
    files: sources.size,
    sourceBytes: snapshot.total,
    inlineBytes: packet.metrics.bytes,
    selectedFiles: packet.metrics.files,
    inlineLines: packet.metrics.lines,
    analysisMs: Math.round(performance.now() - start),
  };
  const catalog = new WorkingSources(snapshot),
    search = new TaskSearch(catalog.refresh());
  search.index();
  const prior = new Map(search.documents.map((d) => [d.file, d]));
  await writeFile(
    path.join(folder, 'billing.ts'),
    sources.get('billing.ts') + '\nexport const nextBookingDeadline = 7;\n',
  );
  const refresh = performance.now();
  search.update(catalog.refresh());
  const hits = search.find('Explain nextBookingDeadline', 'general', new Set(), new Set());
  assert.equal(hits[0].file, 'billing.ts');
  const reused = search.documents.filter((d) => d === prior.get(d.file)).length;
  assert.equal(reused, 399);
  metrics.followup = {
    reusedDocuments: reused,
    reindexedDocuments: search.documents.length - reused,
    refreshAndSearchMs: Math.round(performance.now() - refresh),
  };
  search.db?.close();
  if (process.env.TRACECODE_TOKENIZER) {
    const { encode } = await import(process.env.TRACECODE_TOKENIZER);
    metrics.wholeProjectTokens = [...sources].reduce(
      (sum, [f, s]) => sum + encode(f + '\n' + s).length,
      0,
    );
    metrics.packetTokens = encode(packet.content).length;
    metrics.tokenizer = 'o200k_base';
  }
  console.log(JSON.stringify(metrics));
} finally {
  await snapshot?.close();
  await rm(folder, { recursive: true, force: true });
}
