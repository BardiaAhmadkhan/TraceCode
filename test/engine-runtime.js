import assert from 'node:assert/strict';
import { mkdtemp, cp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Studio } from '../lib/studio/manager.js';
import { buildSelection } from '../lib/coding/selection.js';
import { query } from '../lib/queries.js';
import { call } from '../lib/studio/engine.js';
const scratch = await mkdtemp(path.join(os.tmpdir(), 'tracecode-wire-service-'));
const studio = new Studio('http://127.0.0.1:4123');
let snapshot;
try {
  await cp(fileURLToPath(new URL('./fixtures/otlp-service', import.meta.url)), scratch, {
    recursive: true,
  });
  await studio.open(scratch);
  const p = studio.current,
    run = p.run;
  snapshot = p.snapshot;
  assert.ok(run);
  await run.job;
  assert.equal(run.status, 'running', run.error || run.output);
  const trace = 'bc'.repeat(16),
    parent = 'dc'.repeat(8);
  const reply = await run.runner.bridge.request('GET', '/checkout', {
    traceparent: '00-' + trace + '-' + parent + '-01',
  });
  assert.equal(reply.status, 200, reply.body.toString());
  assert.deepEqual(JSON.parse(reply.body.toString()), { receipts: [1, 1], protocol: 'http/protobuf' });
  const spans = studio.trace(p.id, trace).spans;
  const saved = spans.filter((s) => s.service === 'python-ledger');
  assert.equal(saved.length, 1);
  const [s] = saved;
  assert.equal(s.parentId, parent);
  assert.equal(s.status, 'error');
  assert.deepEqual(s.exceptionTypes, ['OperationalError']);
  assert.equal(s.source.file, 'backend/ledger.sql');
  assert.equal(s.source.verification, 'runtime-hash');
  const packet = buildSelection(p, { kind: 'interaction', traceId: trace, spanId: s.spanId }, 4096);
  assert.match(packet.content, /2 \| SELECT count\(\*\) FROM pending_orders/);
  const dispatched = await run.runner.bridge.request('POST', '/dispatch', {
    traceparent: '00-' + trace + '-' + parent + '-01',
  });
  assert.equal(dispatched.status, 202, dispatched.body.toString());
  const { token } = JSON.parse(dispatched.body.toString());
  let state;
  for (let poll = 0; poll < 100 && state !== 'Worker finished'; poll++) {
    const reply = await run.runner.bridge.request('GET', '/job/' + token);
    assert.equal(reply.status, 200, reply.body.toString());
    state = JSON.parse(reply.body.toString()).state;
    if (state === 'Pending') await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(state, 'Worker finished');
  const publish = studio.trace(p.id, trace).spans.find((s) => s.kind === 4);
  const graph = query('get_linked_execution', p.archive.store, {
    traceId: trace,
    spanId: publish.spanId,
  });
  assert.equal(graph.workers[0].consumer.traceId, token);
  const allocation = graph.workers[0].operations.find((s) => s.status === 'error');
  assert.equal(allocation.source.verification, 'runtime-hash');
  assert.equal(allocation.source.file, 'backend/allocation.sql');
  const queued = buildSelection(
    p,
    { kind: 'interaction', traceId: trace, spanId: publish.spanId },
    4096,
  );
  assert.match(queued.content, /2 \| INSERT INTO reserved_stock DEFAULT VALUES/);
  console.log(
    'A Python thread-pool job exported its own trace. Selecting its publisher returned the verified SQL failure from the consumer.',
  );
  console.log(
    'Python generated schema → gzip protobuf → sandbox bridge → archive → verified SQL excerpt. Both partial receipts rejected one invalid span; replay retained one ledger operation.',
  );
} finally {
  try {
    await studio.close();
    if (snapshot) {
      await assert.rejects(stat(snapshot.parent), { code: 'ENOENT' });
      if (snapshot.provider) {
        for (const pre of [
          ['ps', '-aq'],
          ['network', 'ls', '-q'],
          ['volume', 'ls', '-q'],
          ['image', 'ls', '-q'],
        ])
          assert.equal(
            (
              await call(snapshot.provider, [
                ...pre,
                '--filter',
                'label=org.tracecode.session=' + snapshot.lease.id,
              ])
            )
              .toString()
              .trim(),
            '',
          );
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
  }
}
