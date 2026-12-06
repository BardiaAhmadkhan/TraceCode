import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.js';
import { query } from '../lib/queries.js';
import { field, pack, span, tid, sid } from './fixtures.js';

const root = mkdtempSync(path.join(tmpdir(), 'tracecode-benchmark-'));
const store = new Store({ root, db: path.join(root, 'benchmark.sqlite') });
try {
  writeFileSync(path.join(root, 'pricing.ts'), 'export function price() { return 850; }\n');
  const traceCount = 500,
    perTrace = 32;
  const start = performance.now();
  for (let i = 1; i <= traceCount; i++) {
    const records = Array.from({ length: perTrace }, (_, j) =>
      span(j + 1, {
        traceId: tid(i),
        parentSpanId: j ? sid(Math.floor((j - 1) / 2) + 1) : '',
        name: j ? 'Operation ' + (j % 6) : 'Quote',
        links: j === 1 && i > 1 ? [{ traceId: tid(1), spanId: sid(1) }] : undefined,
        status: { code: j === 1 && !(i % 5) ? 2 : 1 },
        attributes: j
          ? [
              field('code.file.path', 'pricing.ts'),
              field('code.line.number', 1),
              ...(j === 1 && !(i % 5)
                ? [field('http.response.status_code', 503), field('error.type', 'TemporaryFailure')]
                : []),
            ]
          : [field('tracecode.feature', 'quote.' + (i % 10))],
      }),
    );
    store.ingest(pack(records));
  }
  const ingestMs = Math.round(performance.now() - start);
  const timings = {},
    firstQueryMs = {};
  for (const [name, args] of [
    ['list_traces', { limit: 40 }],
    ['search_spans', { service: 'app', httpStatus: 503, errorType: 'TemporaryFailure', limit: 40 }],
    [
      'get_span_links',
      { traceId: tid(1), spanId: sid(1), direction: 'incoming', offset: 250, limit: 20 },
    ],
    ['get_context', { traceId: tid(traceCount), maxChars: 4000 }],
    ['find_impact', { file: 'pricing.ts', symbol: 'price' }],
    ['get_graph', {}],
  ]) {
    const samples = [];
    for (let n = 0; n < 5; n++) {
      const at = performance.now();
      const result = query(name, store, args);
      samples.push(performance.now() - at);
      if (name === 'get_context') assert.ok(JSON.stringify(result).length <= 4000);
      if (name === 'search_spans') assert.equal(result.spans.length, 40);
      if (name === 'get_span_links') {
        assert.equal(result.summary.incoming, 499);
        assert.equal(result.links.length, 20);
      }
      if (name === 'find_impact') assert.equal(result.features.length, 10);
    }
    firstQueryMs[name] = Number(samples[0].toFixed(2));
    timings[name] = Number(samples.sort((a, b) => a - b)[2].toFixed(2));
  }
  store.ingest(pack([span(1, { traceId: tid(traceCount + 1), name: 'Unrelated event' })]));
  const afterWrite = performance.now();
  assert.equal(
    query('find_impact', store, { file: 'pricing.ts', symbol: 'price' }).features.length,
    10,
  );
  const impactAfterUnrelatedAppendMs = +(performance.now() - afterWrite).toFixed(2);
  const symbols = Array.from(
    { length: 2200 },
    (_, i) => 'export function price' + i + '() { return ' + i + '; }',
  ).join('\r\n');
  writeFileSync(path.join(root, 'symbols.ts'), symbols);
  store.sources.locate({ file: 'symbols.ts', line: 1, column: 25 });
  const symbolSamples = [];
  for (let k = 0; k < 5; k++) {
    const at = performance.now();
    for (let i = 0; i < 500; i++) {
      const idx = (i * 977 + k * 149) % 2200;
      assert.equal(
        store.sources.locate({ file: 'symbols.ts', line: idx + 1, column: 25 }).symbol,
        'price' + idx,
      );
    }
    symbolSamples.push(performance.now() - at);
  }
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        sqlite: process.versions.sqlite,
        traceCount,
        perTrace,
        spans: traceCount * perTrace,
        ingestMs,
        median500SymbolLookupsMs: +symbolSamples.sort((a, b) => a - b)[2].toFixed(2),
        impactAfterUnrelatedAppendMs,
        firstQueryMs,
        medianQueryMs: timings,
      },
      null,
      2,
    ),
  );
} finally {
  store.close();
  if (
    path.dirname(realpathSync(root)) === realpathSync(tmpdir()) &&
    path.basename(root).startsWith('tracecode-benchmark-')
  )
    rmSync(root, { recursive: true, force: true });
}
