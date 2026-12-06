import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { query } from '../lib/queries.js';
import { buildSelection } from '../lib/coding/selection.js';
import { field, pack, sid, span, tid } from './fixtures.js';

const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-queue-assessment-'));
const files = {
  'index.html': '<button>Submit order</button>',
  'checkout.go': 'package checkout\nfunc Send() { /* ENQUEUED */ }',
  'worker.rs': 'pub fn handle() { /* VERIFIED_WORKER */ }',
  'ledger.sql': '-- Billing\nINSERT INTO allocations DEFAULT VALUES; -- VERIFIED_WRITE',
  'receipt.py': 'def deliver():\n    return "VERIFIED_RECEIPT"',
  'batch.php': '<?php /* SHARED_INPUT_CHILD */',
  'monitor.cpp': 'void ping() { /* INDEPENDENT_ROOT */ }',
  'outside.java': 'class Outside { /* UNRELATED_JOB */ }',
};
const workflow = '196edb80-4563-44fa-9cb5-5015a83cf013';
const addr = (trace, id) => ({ traceId: tid(trace), spanId: sid(id) });
let snapshot, store, briefs;
try {
  for (const [name, data] of Object.entries(files)) await writeFile(path.join(dir, name), data);
  snapshot = await snapshotProject(dir);
  store = new Store({ root: dir, db: ':memory:' });
  const project = { id: 'queue-assessment', snapshot, archive: { store } };
  function op(trace, id, parent, name, kind, file, more = {}) {
    return span(id, {
      ...addr(trace, id),
      name,
      kind,
      ...(parent && { parentSpanId: sid(parent) }),
      attributes: [
        ...(file
          ? [
              field('code.file.path', file),
              field('code.line.number', more.line ?? 1),
              field('tracecode.source.sha256', snapshot.files.get(file).hash),
            ]
          : []),
        ...(more.fields ?? []),
      ],
      ...(more.error && { status: { code: 2 } }),
      ...(more.links && { links: more.links }),
    });
  }
  const send = addr(1, 2),
    next = addr(2, 4),
    other = addr(4, 1);
  const click = op(1, 1, 0, 'Submit order', 1, 'index.html', {
    fields: [field('tracecode.layer', 'ui'), field('tracecode.workflow.id', workflow)],
  });
  const retain = (service, ...records) => assert.deepEqual(store.ingest(pack(records, service)), {});
  retain('web', click, op(1, 2, 1, 'Publish order', 4, 'checkout.go', { line: 2 }));
  const choose = { kind: 'workflow', id: workflow, traceIds: [tid(1)] };
  const task = 'Diagnose why this workflow fails.';
  briefs = new ProjectBriefs(project);
  const beforeArrival = await briefs.prepare({ selection: choose, task });
  // Deliberately ingest the second job before its producer and the batch before its other input.
  retain('mail', op(3, 1, 0, 'Deliver receipt', 5, 'receipt.py', { line: 2, links: [next] }));
  retain(
    'billing',
    op(2, 1, 0, 'Handle order', 5, 'worker.rs', { links: [send] }),
    op(2, 2, 1, 'Write allocation', 1, 'ledger.sql', {
      line: 2,
      error: true,
      fields: [field('db.system.name', 'sqlite')],
    }),
    op(2, 4, 1, 'Publish receipt', 4, null),
    op(2, 7, 0, 'Health poll', 1, 'monitor.cpp', { error: true }),
    op(2, 8, 1, 'Separate subscription', 5, 'outside.java', { links: [other], error: true }),
  );
  retain(
    'aggregate',
    op(5, 1, 0, 'Batch process', 5, null, { links: [send, other] }),
    op(5, 2, 1, 'Different item failed', 1, 'batch.php', { error: true }),
  );
  retain('other', op(4, 1, 0, 'Unrelated publish', 4, 'outside.java'));
  const packet = await briefs.prepare({ selection: choose, task });
  const handoff = formatHandoff(packet, task);
  const inLedger = (f) => packet.ledger.some((r) => r.file === f);
  const anchors = ['worker.rs', 'ledger.sql', 'receipt.py'];
  const distractors = ['monitor.cpp', 'batch.php', 'outside.java'];
  const visual = await briefs.prepare({
    selection: choose,
    task: 'Only change the padding on the selected button.',
  });
  const results = {
    recordedIncomingLinks: query('get_span_links', store, { ...send, direction: 'incoming' }).summary
      .incoming,
    linkedWorkerFiles: anchors.filter(inLedger),
    unrelatedFiles: distractors.filter(inLedger),
    verifiedWorkerFailureInline: /2 \| INSERT INTO allocations/.test(handoff),
    sharedBoundaryExplained: /multiple recorded links/.test(handoff),
    refreshedAfterWorkerArrival: beforeArrival.id !== packet.id,
    directErrors: packet.brief.recording.errors,
    visualIncludesWorkerFiles: visual.ledger.some((r) => anchors.includes(r.file)),
    sourceBytes: packet.metrics.bytes,
    sourceBudget: packet.budget,
  };
  console.log(JSON.stringify(results, null, 2));
  if (!process.argv.includes('--measure')) {
    assert.deepEqual(results.linkedWorkerFiles, anchors);
    assert.deepEqual(results.unrelatedFiles, []);
    assert.equal(results.verifiedWorkerFailureInline, true);
    assert.equal(results.sharedBoundaryExplained, true);
    assert.equal(results.refreshedAfterWorkerArrival, true);
    assert.equal(results.directErrors, 0);
    assert.equal(results.visualIncludesWorkerFiles, false);
    assert.ok(results.sourceBytes <= results.sourceBudget);
    assert.equal(results.sourceBytes, Buffer.byteLength(packet.content));
    const selected = buildSelection(
      project,
      { kind: 'interaction', traceId: tid(1), spanId: sid(2) },
      4096,
    );
    assert.deepEqual(
      anchors.filter((f) => selected.ledger.some((r) => r.file === f)),
      anchors,
    );
    await writeFile(path.join(dir, 'ledger.sql'), '-- modified after capture');
    const stale = buildSelection(project, choose, 4096);
    assert.ok(!stale.ledger.some((r) => r.file === 'ledger.sql'));
    assert.equal(stale.continuity.unresolved, 1);
    assert.deepEqual(
      stale.continuity.locations.filter((loc) => !loc.currentFile),
      [{ file: 'ledger.sql', line: 2 }],
    );
    const explanation = formatHandoff(stale, task);
    assert.match(explanation, /Earlier ledger\.sql:2 → unresolved/);
    assert.doesNotMatch(explanation, /VERIFIED_WRITE/);
  }
} finally {
  await briefs?.close();
  store?.close();
  await snapshot?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
