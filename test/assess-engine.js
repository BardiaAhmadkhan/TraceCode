import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { Store } from '../lib/store.js';
import { buildSelection, selectionSeeds } from '../lib/coding/selection.js';
import { field, pack, sid, tid } from './fixtures.js';

const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-evidence-assessment-'));
const workflowId = '196edb80-4563-44fa-9cb5-5015a83cf013';
const firstButton = '<button data-handler="reserveRoom">Reserve now</button>',
  secondButton = '<button data-handler="cancelHold">Release hold</button>';
const wide =
  '<main>' +
  'x'.repeat(17550) +
  firstButton +
  'y'.repeat(25000) +
  secondButton +
  'z'.repeat(13500) +
  '</main>';
const files = {
  'controls.html': wide,
  'a-render.c': Array.from({ length: 440 }, (_, i) =>
    [
      '/* paint work */',
      'void paint_' + i + '(void) {}',
      ...Array(13).fill('/* rendering context */'),
    ].join('\n'),
  ).join('\n'),
  'screen.html': '<button>Reserve</button>',
  'details.html': '<button>Confirm</button>',
  'server.go': 'package main\nfunc reserve() { writeReservation() }',
  'z-storage.sql': '-- author-owned storage\nINSERT INTO reservations DEFAULT VALUES; -- MATCH_STORAGE',
  'z-payment.go': 'package main\nfunc capture() { /* MATCH_PAYMENT */ }',
  'z-background.go': 'package main\nfunc background() { /* UNRELATED_ROOT */ }',
};
let capture, store, briefs;
try {
  for (const [name, data] of Object.entries(files)) await writeFile(path.join(dir, name), data);
  capture = await snapshotProject(dir);
  store = new Store({ root: dir, db: ':memory:' });
  const project = { id: 'assessment', snapshot: capture, archive: { store } };
  function event(trace, id, parent, name, layer, file, line, more = {}) {
    const attributes = [field('tracecode.layer', layer)];
    if (file)
      attributes.push(
        field('code.file.path', file),
        field('code.line.number', line),
        field('tracecode.source.sha256', capture.files.get(file).hash),
      );
    if (!parent && layer === 'ui')
      attributes.push(
        field('tracecode.workflow.id', workflowId),
        field('tracecode.workflow.step', name),
      );
    if (more.http) attributes.push(field('http.response.status_code', more.http));
    const t = BigInt(trace) * 1000000000n + BigInt(more.at ?? id) * 1000n;
    return {
      traceId: tid(trace),
      spanId: sid(id),
      ...(parent && { parentSpanId: sid(parent) }),
      name,
      kind: 1,
      attributes,
      startTimeUnixNano: String(t),
      endTimeUnixNano: String(t + BigInt(more.duration ?? 10) * 1000n),
      ...(more.error && { status: { code: 2 } }),
    };
  }
  const spans = [event(1, 1, 0, 'Click Reserve', 'ui', 'screen.html', 1, { duration: 50000 })];
  for (let i = 0; i < 440; i++)
    spans.push(event(1, i + 2, 1, 'Paint ' + i, 'ui', 'a-render.c', i * 15 + 2));
  spans.push(
    event(1, 500, 1, 'Reserve inventory', 'server', 'server.go', 2, { duration: 2500 }),
    event(1, 501, 500, 'Write reservation', 'database', 'z-storage.sql', 2, {
      error: true,
      duration: 880,
    }),
    event(1, 900, 0, 'Background poll', 'internal', 'z-background.go', 2, { error: true }),
  );
  const next = [
    event(2, 1, 0, 'Click Confirm', 'ui', 'details.html', 1, { duration: 9000 }),
    event(2, 2, 1, 'Capture payment', 'server', 'z-payment.go', 2, { http: 503, duration: 3200 }),
  ];
  assert.deepEqual(store.ingest(pack([...spans, ...next])), {});
  const selection = { kind: 'workflow', id: workflowId, traceIds: [tid(1), tid(2)] };
  const start = performance.now(),
    packet = buildSelection(project, selection, 4096),
    elapsedMs = performance.now() - start;
  const basis = selectionSeeds(project, selection, () => {});
  const focussed = buildSelection(
    project,
    { kind: 'interaction', traceId: tid(1), spanId: sid(501) },
    4096,
  );
  const targetFiles = ['z-storage.sql', 'z-payment.go'];
  briefs = new ProjectBriefs(project);
  const task = 'Diagnose the failed reservation and the 503 while confirming payment.';
  const diagnostic = await briefs.prepare({ selection, task });
  const visual = await briefs.prepare({
    selection,
    task: 'Change only the contrast and padding on the selected buttons.',
  });
  const shared = [
    'Validate cart · server/validate.go:18',
    'Reserve inventory · warehouse/service.go:22',
    'Write reservation · schema/ledger.sql:12',
  ];
  const repeated = {
    content: 'Fixed excerpt.',
    notes: [],
    metrics: {},
    brief: {
      choice: 'auto',
      title: 'Explain the workflow',
      candidates: [],
      recording: {
        operations: 48,
        errors: 0,
        layers: ['ui', 'server', 'database'],
        steps: Array.from({ length: 12 }, (_, i) => ({
          label: 'Reserve item ' + i,
          traceId: tid(i + 1),
          layers: ['ui', 'server', 'database'],
          operations: 4,
          path: ['Click item ' + i + ' · screen.html:' + (i + 1), ...shared],
          locations: [],
        })),
      },
    },
  };
  const handoff = formatHandoff(repeated, task);
  const items = [firstButton, secondButton].map((tag, i) => ({
    label: ['Reserve now', 'Release hold'][i],
    selection: { kind: 'source', file: 'controls.html', line: 1, column: wide.indexOf(tag) + 2 },
  }));
  const wideRows = [4096, 12288, 32768].map((budget) => {
    const p = buildSelection(project, { kind: 'group', items }, budget, 'direct');
    return {
      budget,
      bytes: p.metrics.bytes,
      handlers: ['reserveRoom', 'cancelHold'].filter((word) => p.content.includes(word)).length,
    };
  });
  const results = {
    longLineSourceBytes: Buffer.byteLength(wide),
    longLinePackets: wideRows,
    automaticDiagnosisBytes: Buffer.byteLength(diagnostic.content),
    automaticDiagnosisFailureSites: ['MATCH_STORAGE', 'MATCH_PAYMENT'].filter((s) =>
      diagnostic.content.includes(s),
    ).length,
    visualIncludesBackend: visual.ledger.some((r) => targetFiles.includes(r.file)),
    visualIncludesUi: visual.ledger.some((r) => r.file === 'screen.html'),
    repeatedBriefBytes: Buffer.byteLength(handoff),
    events: spans.length + next.length,
    budgetBytes: 4096,
    actualBytes: Buffer.byteLength(packet.content),
    terminalSitesInPacket: ['MATCH_STORAGE', 'MATCH_PAYMENT'].filter((v) => packet.content.includes(v))
      .length,
    terminalSitesInLedger: targetFiles.filter((f) => packet.ledger.some((r) => r.file === f)).length,
    terminalSitesInStepSummaries: targetFiles.filter((f, i) =>
      basis.recording.steps[i].path?.some((s) => s.includes(f)),
    ).length,
    detachedFailureCounted: basis.recording.failures.some((f) => f.includes('Background poll')),
    selectedOperationHasUiAncestor: focussed.ledger.some((r) => r.file === 'screen.html'),
    milliseconds: Number(elapsedMs.toFixed(2)),
  };
  console.log(JSON.stringify(results, null, 2));
  if (!process.argv.includes('--measure')) {
    assert.ok(wideRows.every((row) => row.handlers === 2 && row.bytes <= row.budget));
    assert.equal(results.automaticDiagnosisFailureSites, 2);
    assert.equal(results.visualIncludesBackend, false);
    assert.equal(results.visualIncludesUi, true);
    assert.equal(results.terminalSitesInPacket, 2);
    assert.equal(results.terminalSitesInLedger, 2);
    assert.equal(results.terminalSitesInStepSummaries, 2);
    assert.equal(results.detachedFailureCounted, false);
    assert.ok(results.selectedOperationHasUiAncestor);
    assert.ok(results.actualBytes <= 4096);
  }
} finally {
  await briefs?.close();
  store?.close();
  await capture?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
