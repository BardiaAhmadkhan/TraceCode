import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { Store } from '../lib/store.js';
import { query } from '../lib/queries.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { field, pack, sid, span, tid } from './fixtures.js';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'tracecode-elapsed-assessment-'));
let store, snapshot, briefs;
try {
  const files = {
    'screen.html': '<button>Check out</button>',
    'dispatch.go': 'package cart\nfunc Quote() { coordinate() }',
    'tariff.sql': 'select 1; -- tariff',
    'stock.rs': 'pub fn available() {}',
    'cache.py': 'def cache(): pass',
  };
  for (const [f, text] of Object.entries(files)) await writeFile(path.join(tmp, f), text);
  snapshot = await snapshotProject(tmp);
  store = new Store({ root: tmp, db: ':memory:', maxTraces: 1200 });
  const wf = '1bd041cd-5177-4f63-a5d2-d62eb54ecfe5';
  let sequence = 0;
  function emit(feature, nodes) {
    const trace = ++sequence,
      base = 1700000000000000000n + BigInt(trace) * 10000000000n;
    const records = nodes.map(([id, parent, name, start, end, file, layer]) =>
      span(id, {
        traceId: tid(trace),
        ...(parent && { parentSpanId: sid(parent) }),
        name,
        startTimeUnixNano: String(base + BigInt(Math.round(start * 1e6))),
        endTimeUnixNano: String(base + BigInt(Math.round(end * 1e6))),
        attributes: [
          field('tracecode.layer', layer ?? 'server'),
          ...(id === 1
            ? [field('tracecode.feature', feature), field('tracecode.workflow.id', wf)]
            : []),
          field('code.file.path', file),
          field('code.line.number', file === 'dispatch.go' ? 2 : 1),
          field('tracecode.source.sha256', snapshot.files.get(file).hash),
        ],
      }),
    );
    const payload = pack(records, 'checkout');
    payload.resourceSpans[0].resource.attributes.push(field('service.instance.id', 'fixture-process'));
    assert.deepEqual(store.ingest(payload), {});
    return tid(trace);
  }
  function layout(kind, jitter, scale) {
    const n = (x) => x * scale + jitter;
    const a = n(80),
      b = n(70),
      serial = kind === 'serial',
      single = kind === 'duration';
    const bStart = serial ? a : 0,
      aEnd = single ? a + 55 * scale : a;
    const end = Math.max(aEnd, bStart + b);
    return [
      [1, 0, 'Click checkout', 0, end + 24, 'screen.html', 'ui'],
      [2, 1, 'Coordinate quote', 10, 10 + end, 'dispatch.go'],
      [3, 2, 'Read rate', 10, 10 + aEnd, 'tariff.sql', 'database'],
      [4, 2, 'Check stock', 10 + bStart, 10 + bStart + b, 'stock.rs'],
    ];
  }
  function parallel(changed, jitter, scale) {
    const end = (changed ? 335 : 290) * scale + jitter;
    return [
      [1, 0, 'Click checkout', 0, end + 10, 'screen.html', 'ui'],
      [2, 1, 'Prefetch cache', 0, (changed ? 220 : 140) * scale + jitter, 'cache.py'],
      [3, 1, 'Inventory window', 0, 230 * scale, 'stock.rs'],
      [4, 1, 'Price order', 230 * scale, end, 'tariff.sql', 'database'],
    ];
  }
  const score = {
    serializedCases: 0,
    serializedRankedFirst: 0,
    overlappedDistractorCases: 0,
    exposedDelayRankedFirst: 0,
    unchangedAndDurationOnlyControls: 0,
    incorrectOverlapFindings: 0,
  };
  let example, exampleId;
  for (let round = 0; round < 12; round++) {
    const scale = 0.55 + round * 0.13;
    for (const kind of ['serial', 'masked', 'unchanged', 'duration']) {
      const key = 'quote.' + round + '.' + kind;
      for (let i = 0; i < 10; i++)
        emit(
          key,
          kind === 'masked'
            ? parallel(false, ((i % 5) - 2) / 4, scale)
            : layout('normal', ((i % 5) - 2) / 4, scale),
        );
      const id = emit(key, kind === 'masked' ? parallel(true, 0, scale) : layout(kind, 0, scale));
      const result = query('investigate_trace', store, { traceId: id });
      if (kind === 'serial') {
        score.serializedCases++;
        score.serializedRankedFirst += Number(
          result.findings[0]?.kind === 'overlap_loss' &&
            result.findings[0]?.operation === 'Coordinate quote',
        );
        if (round === 0) {
          example = result;
          exampleId = id;
        }
      } else if (kind === 'masked') {
        score.overlappedDistractorCases++;
        score.exposedDelayRankedFirst += Number(result.findings[0]?.operation === 'Price order');
      } else {
        score.unchangedAndDurationOnlyControls++;
        score.incorrectOverlapFindings += Number(
          result.findings.some((f) => f.kind === 'overlap_loss'),
        );
      }
    }
  }
  const project = { id: 'elapsed-fixture', snapshot, archive: { store } };
  briefs = new ProjectBriefs(project);
  const selection = { kind: 'workflow', id: wf, traceIds: [exampleId] },
    task = 'Why is checkout slower now?';
  const packet = await briefs.prepare({ selection, task });
  const handoff = formatHandoff(packet, task);
  const visual = await briefs.prepare({
    selection,
    task: 'Only change the padding of the selected button.',
  });
  const measured = {
    ...score,
    checkoutFinding: example.findings[0]?.operation ?? null,
    schedulingEvidenceInRequest: /lost overlap|less overlap/i.test(handoff),
    coordinatingLineIncluded: /2 \| func Quote\(\) \{ coordinate\(\) \}/.test(handoff),
    sourceBytes: packet.metrics.bytes,
    budget: packet.budget,
    visualIncludesTiming: /lost overlap|less overlap/i.test(formatHandoff(visual, 'Change padding')),
  };
  if (process.argv.includes('--scale'))
    measured.scale = await (await import('./elapsed-scale.js')).elapsedScale(tmp);
  console.log(JSON.stringify(measured, null, 2));
  if (!process.argv.includes('--measure')) {
    assert.equal(score.serializedRankedFirst, 12);
    assert.equal(score.exposedDelayRankedFirst, 12);
    assert.equal(score.incorrectOverlapFindings, 0);
    assert.ok(measured.schedulingEvidenceInRequest && measured.coordinatingLineIncluded);
    assert.equal(measured.visualIncludesTiming, false);
    assert.equal(Buffer.byteLength(packet.content), packet.metrics.bytes);
    assert.ok(packet.metrics.bytes <= packet.budget);
  }
} finally {
  await briefs?.close();
  store?.close();
  await snapshot?.close();
  await rm(tmp, { recursive: true, force: true, maxRetries: 4 });
}
