import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../lib/store.js';
import { AnalysisReader } from '../lib/analysis-reader.js';
import { startWorkbench } from '../lib/server.js';
import { query, remoteQuery } from '../lib/queries.js';
import { recordLatencyExample } from '../examples/pricing/latency.js';
import { workspace, tid, sid, pack, span, field } from './fixtures.js';
import { capture } from './investigation-fixtures.js';

function fill(store, count = 10) {
  for (let id = 1; id <= count; id++)
    capture(
      store,
      id,
      Array.from({ length: 512 }, (_, i) => ({
        id: i + 1,
        parent: i ? Math.floor((i + 1) / 2) : null,
        name: 'Operation ' + i,
        start: i / 1000,
        end: 1500 - i / 1000,
      })),
    );
}

test('read-only worker deduplicates only same-revision requests and leaves the writer usable while work is pending', async (t) => {
  const { root } = workspace(t),
    db = path.join(root, 'store.sqlite'),
    writer = new Store({ root, db });
  const reader = new AnalysisReader(writer, db);
  try {
    fill(writer);
    const args = { traceId: tid(10) },
      first = reader.run('investigate_trace', args);
    assert.ok(first instanceof Promise);
    assert.equal(first, reader.run('investigate_trace', args));
    const other = new Store({ root, db });
    try {
      capture(other, 10, [{ id: 620, parent: 1, name: 'Late failure', start: 8, end: 9, error: true }]);
    } finally {
      other.close();
    }
    const latest = reader.run('investigate_trace', args);
    assert.notEqual(first, latest);
    assert.equal(
      query('get_source', writer, { traceId: tid(10), spanId: sid(620) }).timing.durationMs,
      1,
    );
    await first;
    const result = await latest;
    assert.equal(result.findings[0].operation, 'Late failure');
    assert.equal(result.coverage.spanCount, 513);
    assert.deepEqual(result, query('investigate_trace', writer, args));
    const readOnly = new Store({ root, db, readOnly: true });
    try {
      assert.throws(() => readOnly.ingest({}), /read-only/);
      assert.throws(() => readOnly.sql.exec('DELETE FROM traces'), /readonly|read-only/i);
    } finally {
      readOnly.close();
    }
  } finally {
    await reader.close();
    writer.close();
  }
});

test('archive analysis applies backpressure, recovers after a failed worker, and releases pending jobs during close', async (t) => {
  const { root } = workspace(t),
    db = path.join(root, 'archive.sqlite'),
    s = new Store({ root, db }),
    reader = new AnalysisReader(s, db);
  try {
    fill(s);
    const jobs = Array.from({ length: 8 }, (_, i) =>
      reader.run('investigate_trace', { traceId: tid(i + 1) }),
    );
    const failed = Promise.allSettled(jobs);
    assert.throws(
      () => reader.run('investigate_trace', { traceId: tid(9) }),
      (e) => e.status === 503,
    );
    await reader.worker.terminate();
    assert.ok((await failed).every((r) => r.status === 'rejected' && r.reason.status === 503));
    assert.equal(
      (await reader.run('investigate_trace', { traceId: tid(10) })).history.referenceRuns,
      9,
    );
    const duringClose = reader.run('find_impact', { file: 'pricing.js' });
    const status = assert.rejects(duringClose, (e) => e.status === 503);
    await reader.close();
    await status;
    assert.throws(
      () => reader.run('list_traces', {}),
      (e) => e.status === 503,
    );
  } finally {
    await reader.close();
    s.close();
  }
});

test('HTTP analysis and ingestion coexist on a disk archive and a subsequent read sees the new span', async (t) => {
  const { root } = workspace(t),
    app = await startWorkbench({ root, db: path.join(root, 'http.sqlite'), port: 0 });
  try {
    fill(app.store);
    const pending = remoteQuery(app.origin, 'investigate_trace', { traceId: tid(10) });
    const late = span(700, {
      traceId: tid(10),
      name: 'Recovered result',
      parentSpanId: sid(1),
      startTimeUnixNano: '1700000100001000000',
      endTimeUnixNano: '1700000100002000000',
      status: { code: 2 },
    });
    const post = await fetch(app.origin + '/v1/traces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(pack([late])),
    });
    assert.equal(post.status, 200);
    assert.deepEqual(await post.json(), {});
    await pending;
    const result = await remoteQuery(app.origin, 'investigate_trace', { traceId: tid(10) });
    assert.equal(result.coverage.spanCount, 513);
    assert.ok(result.findings.some((f) => f.anchor.spanId === sid(700)));
  } finally {
    await app.close();
  }
});

test('actual Node instrumentation and SQLite operations identify a deliberately delayed lookup on an unchanged path', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const app = await startWorkbench({ root, db: ':memory:', port: 0 });
  try {
    const sample = await recordLatencyExample(app.origin, root);
    const result = await remoteQuery(app.origin, 'investigate_trace', { traceId: sample.traceId });
    const f = result.findings.find(
      (item) => item.kind === 'latency_increase' && item.operation === 'Lookup shipping tariff',
    );
    assert.ok(f);
    assert.equal(sample.referenceTraceIds.length, 12);
    assert.equal(result.history.referenceRuns, sample.referenceTraceIds.length);
    assert.equal(f.anchor.source.file, 'examples/pricing/latency.js');
    assert.ok(f.evidence.observed > f.evidence.median + 25);
    const diff = await remoteQuery(app.origin, 'compare_traces', {
      before: result.history.representativeTraceId,
      after: sample.traceId,
    });
    assert.equal(diff.different, false);
    const packet = await remoteQuery(app.origin, 'get_context', {
      traceId: sample.traceId,
      spanId: f.anchor.spanId,
      maxChars: 1800,
    });
    assert.equal(packet.spans[0].id, f.anchor.spanId);
    assert.ok(packet.spans[0].excerpt.lines.length > 0);
  } finally {
    await app.close();
  }
});

test('batched revision evidence shares only in-flight snapshot reads and sees late writer commits', async (t) => {
  const { root, write } = workspace(t),
    db = path.join(root, 'revision.sqlite'),
    writer = new Store({ root, db }),
    reader = new AnalysisReader(writer, db);
  try {
    write('index.js', 'export const price = 12;\n');
    fill(writer, 9);
    const sites = [
      { file: 'index.js', current: { hash: writer.sources.load('index.js').hash, first: 1, last: 1 } },
    ];
    const initial = reader.sourceEvidence(sites);
    assert.ok(initial instanceof Promise);
    assert.equal(initial, reader.sourceEvidence(sites));
    const other = new Store({ root, db });
    try {
      other.ingest(
        pack([
          span(1, { traceId: tid(50), name: 'Pay', attributes: [field('tracecode.layer', 'ui')] }),
          span(2, {
            traceId: tid(50),
            parentSpanId: sid(1),
            attributes: [field('code.file.path', 'index.js'), field('code.line.number', 1)],
          }),
        ]),
      );
    } finally {
      other.close();
    }
    const latest = reader.sourceEvidence(sites);
    assert.notEqual(initial, latest);
    await initial;
    const expected = await latest;
    assert.deepEqual(
      expected.checks.map((c) => c.label),
      ['Pay'],
    );
    assert.deepEqual(await reader.run('explain_source', { file: 'index.js', line: 1 }), expected);
    assert.throws(() => reader.run('sourceEvidence', { sites }));
    await reader.close();
    assert.throws(() => reader.sourceEvidence(sites));
  } finally {
    await reader.close();
    writer.close();
  }
});
