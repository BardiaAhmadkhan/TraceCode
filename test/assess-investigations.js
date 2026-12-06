import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Store } from '../lib/store.js';
import { query, remoteQuery } from '../lib/queries.js';
import { startWorkbench } from '../lib/server.js';
import { capture } from './investigation-fixtures.js';
import { pack, span, tid } from './fixtures.js';

const root = mkdtempSync(path.join(tmpdir(), 'tracecode-assess-'));
const store = new Store({ root, db: path.join(root, 'archive.sqlite'), maxTraces: 1600 });
let seed = 17863;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
const noise = (base) => base * (0.92 + random() * 0.16);
function shipment(base, count, mode, optional) {
  let at = 7;
  const spans = [];
  for (let i = 0; i < count; i++) {
    const d = noise(base) + (mode === 'slow' ? 65 : mode === 'tail' && i === 1 ? 85 : 0);
    spans.push({
      id: i + 2,
      parent: 1,
      name: 'Load parcel cost',
      layer: 'database',
      start: at,
      end: at + d,
      error: mode === 'error' && i === 1,
    });
    at += d;
  }
  spans.push({ id: 70, parent: 1, name: 'Render preview', start: 8, end: 10 });
  if (optional) spans.push({ id: 71, parent: 1, name: 'Optional receipt', start: 8, end: 10 });
  if (mode === 'branch') spans.push({ id: 72, parent: 1, name: 'Regional policy', start: 8, end: 10 });
  spans.unshift({ id: 1, name: 'Estimate shipment', start: 0, end: at + 5, error: mode === 'error' });
  return spans;
}
let id = 0;
try {
  const score = {
    controls: 0,
    controlsFlagged: 0,
    injected: 0,
    expectedRankedFirst: 0,
    abstentions: 0,
  };
  const expected = {
    slow: 'latency_increase',
    tail: 'latency_increase',
    repeat: 'call_count_increase',
    error: 'terminal_error',
    branch: 'unseen_path',
  };
  for (let round = 0; round < 16; round++)
    for (const mode of ['clean', ...Object.keys(expected)]) {
      const feature = 'estimate.' + round + '.' + mode,
        base = 4 + random() * 12,
        count = 3 + Math.floor(random() * 4);
      for (let j = 0; j < 12; j++)
        capture(store, ++id, shipment(base, count, 'clean', j % 3 === 0), { feature });
      capture(
        store,
        ++id,
        shipment(base, mode === 'repeat' ? count * 4 : count, mode, round % 2 === 0),
        { feature },
      );
      const r = query('investigate_trace', store, { traceId: tid(id) });
      assert.equal(r.history.referenceRuns, 12);
      if (mode === 'clean') {
        score.controls++;
        score.controlsFlagged += Number(r.findings.length > 0);
      } else {
        score.injected++;
        const first = r.findings[0];
        score.expectedRankedFirst += Number(
          first?.kind === expected[mode] &&
            first.operation === (mode === 'branch' ? 'Regional policy' : 'Load parcel cost'),
        );
      }
    }
  // Two ordinary input-size regimes share one feature and route. Hold out a slow-mode
  // run slightly above the reference tail; its higher count and latency are expected.
  for (let k = 0; k < 16; k++) {
    const feature = 'mixed.' + k;
    for (let j = 0; j < 12; j++) {
      const large = j % 4 === 0;
      capture(store, ++id, shipment(large ? 40 : 5, large ? 10 : 3, 'clean', false), { feature });
    }
    capture(store, ++id, shipment(42, 11, 'clean', false), { feature });
    const r = query('investigate_trace', store, { traceId: tid(id) });
    score.controls++;
    score.controlsFlagged += Number(r.findings.length > 0);
  }
  for (let k = 0; k < 8; k++) {
    const feature = 'thin.' + k;
    for (let j = 0; j < 4; j++) capture(store, ++id, shipment(8, 4, 'clean', false), { feature });
    capture(store, ++id, shipment(8, 4, 'slow', false), { feature });
    const r = query('investigate_trace', store, { traceId: tid(id) });
    if (r.history.state === 'limited' && !r.findings.length) score.abstentions++;
  }
  assert.deepEqual(score, {
    controls: 32,
    controlsFlagged: 0,
    injected: 80,
    expectedRankedFirst: 80,
    abstentions: 8,
  });
  const feature = 'scale';
  for (let k = 0; k < 25; k++) {
    const nodes = Array.from({ length: 1024 }, (_, i) => {
      const depth = Math.floor(Math.log2(i + 1));
      return {
        id: i + 1,
        parent: i ? Math.floor((i + 1) / 2) : null,
        name: 'operation ' + i,
        start: depth,
        end: 2000 - depth,
      };
    });
    capture(store, ++id, nodes, { feature });
  }
  const samples = [];
  for (let i = 0; i < 6; i++) {
    const a = performance.now();
    const r = query('investigate_trace', store, { traceId: tid(id) });
    samples.push(performance.now() - a);
    assert.equal(r.history.referenceRuns, 24);
    assert.equal(r.findings.length, 0);
  }
  const app = await startWorkbench({
    root,
    db: path.join(root, 'archive.sqlite'),
    port: 0,
    maxTraces: 1600,
  });
  let parallel;
  try {
    const started = performance.now();
    let done = false;
    const analysis = remoteQuery(app.origin, 'investigate_trace', { traceId: tid(id) }).then((r) => {
      done = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sent = performance.now();
    const receipt = await fetch(app.origin + '/v1/traces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(pack([span(1, { traceId: tid(id + 1) })])),
    });
    assert.equal(receipt.status, 200);
    assert.deepEqual(await receipt.json(), {});
    const exportMs = performance.now() - sent,
      exportFinishedFirst = !done;
    assert.equal((await analysis).history.referenceRuns, 24);
    parallel = {
      coldInvestigationHttpMs: +(performance.now() - started).toFixed(2),
      concurrentExportHttpMs: +exportMs.toFixed(2),
      exportFinishedFirst,
    };
  } finally {
    await app.close();
  }
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        sqlite: process.versions.sqlite,
        seed: 17863,
        controlledCases: score,
        parallel,
        scale: {
          referenceTraces: 24,
          spansPerTrace: 1024,
          coldMs: +samples[0].toFixed(2),
          warmMedianMs: +samples
            .slice(1)
            .sort((a, b) => a - b)[2]
            .toFixed(2),
        },
      },
      null,
      2,
    ),
  );
} finally {
  store.close();
  if (
    path.dirname(realpathSync(root)) === realpathSync(tmpdir()) &&
    path.basename(root).startsWith('tracecode-assess-')
  )
    rmSync(root, { recursive: true, force: true });
}
