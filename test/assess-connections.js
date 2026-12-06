import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { field, tid, sid, span, pack } from './fixtures.js';
const checkout = fileURLToPath(new URL('../', import.meta.url));
const hash = (s) => createHash('sha256').update(s).digest('hex');
const workflow = '2181d420-524f-4191-b3c9-5ed202532a62';
const before =
  'export function reserve(){\n  return totalPrice(12);\n}\nexport function refund(){\n  return returnPrice(3);\n}\n';
const after = before.replace('12', '18');
const oldSql = '-- room bookings\nINSERT INTO bookings SELECT 1;\n',
  newSql = oldSql.replace('1;', '2;');
export async function assessConnections(engine = checkout) {
  const mod = (f) => import(pathToFileURL(path.join(engine, f)).href);
  const [
    { Store },
    { snapshotProject },
    { ProjectVersions },
    { WorkflowRecorder },
    { WorkflowArchive },
    { query, queries },
    { CodingDesk },
    { formatHandoff },
  ] = await Promise.all([
    mod('lib/store.js'),
    mod('lib/studio/snapshot.js'),
    mod('lib/coding/versions.js'),
    mod('lib/studio/workflow.js'),
    mod('lib/studio/workflow-archive.js'),
    mod('lib/queries.js'),
    mod('lib/coding/controller.js'),
    mod('lib/coding/packet-mcp.js'),
  ]);
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tracecode-connections-')),
    root = path.join(temp, 'reservations'),
    state = path.join(temp, 'state');
  let snapshot, store, versions, desk;
  try {
    await mkdir(root);
    await mkdir(state);
    const write = (n, s) => writeFile(path.join(root, n), s);
    await write('pricing.js', before);
    await write('save.sql', oldSql);
    await write('audit.js', 'export const refundAudit=1;\n');
    await write('index.html', '<button>Reserve room</button>\n<button>Issue refund</button>\n');
    snapshot = await snapshotProject(root);
    store = new Store({ root, db: path.join(temp, 'traces.sqlite') });
    const p = {
      id: 'assessment',
      snapshot,
      targets: [],
      archive: { store },
      workflowArchive: new WorkflowArchive(store.sql),
    };
    const action = (trace, n, name, feature, flow = false) =>
      span(n, {
        traceId: tid(trace),
        name,
        attributes: [
          field('tracecode.layer', 'ui'),
          field('tracecode.feature', feature),
          field('tracecode.ui.action', name),
          ...(flow
            ? [field('tracecode.workflow.id', workflow), field('tracecode.workflow.step', name)]
            : []),
        ],
      });
    const op = (trace, n, parent, name, layer, file, line, body, extra = []) =>
      span(n, {
        traceId: tid(trace),
        parentSpanId: sid(parent),
        name,
        attributes: [
          field('tracecode.layer', layer),
          ...(file
            ? [
                field('code.file.path', file),
                field('code.line.number', line),
                field('tracecode.source.sha256', hash(body)),
              ]
            : []),
          ...extra,
        ],
      });
    store.ingest(
      pack([
        action(1, 1, 'Reserve room', 'room.reserve', true),
        op(1, 2, 1, 'POST reservation', 'http'),
        op(1, 3, 2, 'Calculate reservation', 'server', 'pricing.js', 2, before),
        op(1, 4, 3, 'Insert booking', 'database', 'save.sql', 2, oldSql, [
          field('db.system.name', 'sqlite'),
          field('db.operation.name', 'INSERT'),
        ]),
        action(1, 10, 'Issue refund', 'room.refund'),
        op(1, 11, 10, 'Calculate refund', 'server', 'pricing.js', 5, before),
        op(1, 12, 11, 'Audit refund', 'server', 'audit.js', 1, 'export const refundAudit=1;\n'),
      ]),
    );
    store.ingest(
      pack([
        action(2, 1, 'Quote room', 'room.quote'),
        op(2, 2, 1, 'Calculate quote', 'server', 'pricing.js', 2, before),
        action(3, 1, 'Save booking', 'room.save'),
        op(3, 2, 1, 'Save row', 'database', 'save.sql', 2, oldSql),
      ]),
    );
    const receipt = {
      id: workflow,
      steps: [{ traceId: tid(1), label: 'Reserve room', start: '1700000000000000001' }],
      selection: { kind: 'workflow', id: workflow, traceIds: [tid(1)] },
    };
    p.workflowArchive.save(receipt);
    const step = WorkflowRecorder.review(
      receipt,
      (id) => query('get_trace', store, { traceId: id }),
      snapshot.files,
    ).steps[0];
    desk = new CodingDesk({ require: () => p, origin: 'http://127.0.0.1:1' }, () => {}, state);
    versions = desk.versionStore(p);
    const request = 'reservation-change';
    await versions.work('begin', {
      id: request,
      provider: 'codex',
      task: 'Update the reservation amount.',
      trackEdits: true,
    });
    for (const [file, a, b] of [
      ['pricing.js', before, after],
      ['save.sql', oldSql, newSql],
    ]) {
      await write(file, b);
      await versions.work('recordEdit', { id: request, file, before: hash(a), after: hash(b) });
    }
    const done = await versions.work('finish', {
      id: request,
      phase: 'reported',
      trackingComplete: true,
      report: { summary: 'Adjusted reservation amount.', checks: [] },
    });
    const pair = { left: done.base, right: done.outcome, request };
    const diff = await desk.call('versionDiff', { project: p.id, ...pair });
    const impact = query('find_impact', store, { file: 'pricing.js' });
    const packet = await desk.call('prepareTask', {
      project: p.id,
      followupId: request,
      task: 'What should I check after that change?',
    });
    const handoff = formatHandoff(packet, 'What should I check after that change?');
    const result = {
      version: JSON.parse(await readFile(path.join(engine, 'package.json'))).version,
      recordedStepOperations: step.operations,
      unrelatedStepSource: step.files.includes('audit.js'),
      fileWideFeatures: impact.features.map((f) => f.feature),
      changedFiles: diff.total,
      connectedChecks: diff.reasoning?.checks?.map((c) => c.label) ?? [],
      coveredEditSites: diff.reasoning?.coverage?.covered ?? 0,
      capturedSites: diff.reasoning?.sites?.length ?? 0,
      workflowLinked: !!diff.reasoning?.checks?.some((c) => c.workflow?.id === workflow),
      assistantReceivesCheck: handoff.includes('Reserve room'),
      assistantFiles: packet.ledger.map((r) => r.file),
      archiveProvidesReasoning: Object.hasOwn(queries, 'explain_source'),
    };
    if (result.archiveProvidesReasoning) {
      assert.equal(result.recordedStepOperations, 4);
      assert.equal(result.unrelatedStepSource, false);
      assert.deepEqual(result.connectedChecks, ['Reserve room']);
      assert.equal(result.coveredEditSites, 2);
      assert.equal(result.capturedSites, 2);
      assert.equal(result.workflowLinked, true);
      assert.equal(result.assistantReceivesCheck, true);
      assert.deepEqual(new Set(result.assistantFiles), new Set(['pricing.js', 'save.sql']));
      const prepare = (task, args = {}) =>
        desk.call('prepareTask', { project: p.id, task, followupId: request, ...args });
      const explicit = await prepare('Check audit.js for refund tracking.');
      assert.ok(explicit.ledger.some((r) => r.file === 'audit.js'));
      assert.ok(!explicit.brief.previousEdits);
      const other = await prepare('Check returnPrice in the refund calculation.');
      assert.ok(!other.brief.previousEdits);
      const excluded = await prepare('What should I check after that change?', {
        excluded: ['save.sql'],
      });
      assert.ok(!excluded.ledger.some((r) => r.file === 'save.sql'));
      assert.equal(excluded.brief.reasoning.sites.length, 1);
      const selected = await prepare('Which other recorded actions use this source?', {
        selection: { kind: 'interaction', traceId: tid(1), rootSpanId: sid(1) },
      });
      assert.ok(selected.brief.reasoning?.actions.some((a) => a.label === 'Save booking'));
      assert.ok(!selected.brief.reasoning.actions.some((a) => a.label === 'Issue refund'));
      await write('pricing.js', after + '// independent live edit\n');
      const stale = await prepare('What should I check after that change?');
      assert.ok(!stale.ledger.some((r) => r.file === 'pricing.js'));
      assert.ok(stale.notes.some((n) => n.includes('former code was withheld')));
      await versions.work('begin', {
        id: 'unowned',
        provider: 'codex',
        task: 'Inspect audit log.',
        trackEdits: true,
      });
      await write('audit.js', 'export const refundAudit=2;\n');
      const unowned = await versions.work('finish', {
        id: 'unowned',
        phase: 'reported',
        trackingComplete: true,
        report: { summary: 'Inspected.', checks: [] },
      });
      const observed = await desk.call('versionDiff', {
        project: p.id,
        left: unowned.base,
        right: unowned.outcome,
        request: 'unowned',
      });
      assert.ok(observed.rows.some((r) => r.file === 'audit.js' && r.attribution === 'observed'));
      const noReceipt = await prepare('What should I check after that change?', {
        followupId: 'unowned',
      });
      assert.ok(!noReceipt.brief.previousEdits);
    }
    return result;
  } finally {
    await desk?.close();
    store?.close();
    await snapshot?.close();
    if (
      path.dirname(await realpath(temp)) === (await realpath(os.tmpdir())) &&
      path.basename(temp).startsWith('tracecode-connections-')
    )
      await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const baseline = process.argv[2] ? await assessConnections(path.resolve(process.argv[2])) : null;
  const current = await assessConnections();
  console.log(JSON.stringify({ baseline, current }, null, 2));
}
