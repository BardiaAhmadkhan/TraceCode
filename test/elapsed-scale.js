import assert from 'node:assert/strict';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AnalysisReader } from '../lib/analysis-reader.js';
import { Store } from '../lib/store.js';
import { field, pack, sid, span, tid } from './fixtures.js';

export async function elapsedScale(root) {
  const db = path.join(root, 'timing-scale.sqlite'),
    store = new Store({ root, db }),
    reader = new AnalysisReader(store, db);
  try {
    for (let run = 1; run <= 25; run++) {
      const seq = run === 25,
        base = 1700000000000000000n + BigInt(run) * 1000000000n;
      const op = (id, parent, name, start, end) =>
        span(id, {
          traceId: tid(run),
          name,
          ...(parent
            ? { parentSpanId: sid(parent) }
            : { attributes: [field('tracecode.feature', 'checkout.scale')] }),
          startTimeUnixNano: String(base + BigInt(start) * 1000000n),
          endTimeUnixNano: String(base + BigInt(end) * 1000000n),
        });
      const nodes = [
        op(1, 0, 'Checkout', 0, seq ? 175 : 105),
        op(2, 1, 'Coordinate quote', 5, seq ? 155 : 85),
        op(3, 2, 'Rates', 5, 85),
        op(4, 2, 'Stock', seq ? 85 : 5, seq ? 155 : 75),
        op(5, 1, 'Paint', 1, 60),
      ];
      for (let id = 6; id <= 1024; id++) {
        const slot = id - 4,
          depth = Math.floor(Math.log2(slot));
        nodes.push(op(id, 4 + Math.floor(slot / 2), 'Paint ' + slot, 1 + depth, 60 - depth));
      }
      const payload = pack(nodes, 'checkout');
      payload.resourceSpans[0].resource.attributes.push(field('service.instance.id', 'load-fixture'));
      assert.deepEqual(store.ingest(payload), {});
    }
    const input = { traceId: tid(25), timingSpanId: sid(2) };
    const started = performance.now(),
      pending = reader.run('investigate_trace', input);
    let finished = false;
    pending.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    const arrival = performance.now();
    assert.deepEqual(store.ingest(pack([span(1, { traceId: tid(100) })])), {});
    const ingestMs = performance.now() - arrival,
      ingestFinishedFirst = !finished,
      first = await pending;
    const coldMs = performance.now() - started;
    assert.equal(first.findings[0].kind, 'overlap_loss');
    assert.equal(first.history.referenceRuns, 24);
    assert.deepEqual(first.findings[0].evidence.spacingEffectMs, [70, 70]);
    const warm = [];
    for (let i = 0; i < 16; i++) {
      const at = performance.now(),
        report = await reader.run('investigate_trace', input);
      assert.deepEqual(report.findings, first.findings);
      warm.push(performance.now() - at);
    }
    warm.sort((a, b) => a - b);
    return {
      traces: 25,
      spansPerTrace: 1024,
      matchedHistorySpans: first.history.examinedSpans,
      coldMs: +coldMs.toFixed(2),
      warmQueries: warm.length,
      warmMedianMs: +((warm[7] + warm[8]) / 2).toFixed(2),
      writerMsWhilePending: +ingestMs.toFixed(2),
      ingestFinishedFirst,
    };
  } finally {
    await reader.close();
    store.close();
  }
}
