import assert from 'node:assert/strict';
import { mkdtempSync, statSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../lib/store.js';
import { tid, sid, span, pack, field } from './fixtures.js';

const baseline = process.argv[2];
if (!baseline)
  throw new Error('Pass a local TraceCode 0.3.0 checkout with its runtime dependencies installed.');
const { Store: PreviousStore } = await import(pathToFileURL(path.resolve(baseline, 'lib/store.js')));
const folder = mkdtempSync(path.join(tmpdir(), 'tracecode-cost-'));
const batches = Array.from({ length: 256 }, (_, i) =>
  pack(
    Array.from({ length: 24 }, (_, j) =>
      span(j + 1, {
        traceId: tid(i + 1),
        parentSpanId: j ? sid(1) : '',
        name: 'operation ' + j,
        status: { code: j === 1 ? 2 : 1 },
        attributes:
          j === 1 ? [field('http.response.status_code', 503), field('error.type', '503')] : [],
        links: i && j === 1 ? [{ traceId: tid(i), spanId: sid(1) }] : [],
      }),
    ),
  ),
);
const measurements = { previous: [], current: [] };
try {
  for (let round = 0; round < 3; round++) {
    const implementations = [
      ['previous', PreviousStore],
      ['current', Store],
    ];
    if (round % 2) implementations.reverse();
    for (const [name, Implementation] of implementations) {
      const file = path.join(folder, name + round + '.sqlite');
      const store = new Implementation({ root: folder, db: file });
      let elapsed;
      try {
        const start = performance.now();
        for (const batch of batches) assert.deepEqual(store.ingest(batch), {});
        elapsed = performance.now() - start;
        assert.equal(store.sql.prepare('SELECT count(*) AS n FROM spans').get().n, 6144);
      } finally {
        store.close();
      }
      measurements[name].push({ ingestMs: Math.round(elapsed), bytes: statSync(file).size });
    }
  }
  console.log(
    JSON.stringify(
      { node: process.version, sqlite: process.versions.sqlite, spans: 6144, links: 255, measurements },
      null,
      2,
    ),
  );
} finally {
  if (
    path.dirname(realpathSync(folder)) === realpathSync(tmpdir()) &&
    path.basename(folder).startsWith('tracecode-cost-')
  )
    rmSync(folder, { recursive: true, force: true });
}
