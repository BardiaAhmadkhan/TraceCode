import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { BinaryReader, BinaryWriter } from '@bufbuild/protobuf/wire';
import { startWorkbench } from '../lib/server.js';
import { decodeTraceBody, binaryType, exportLimit } from '../lib/otlp-wire.js';
import { workspace, memory, span, pack, field, tid, sid } from './fixtures.js';
function exportBytes(extra = () => {}, invalid = false) {
  const w = new BinaryWriter()
    .tag(1, 2)
    .fork()
    .tag(2, 2)
    .fork()
    .tag(2, 2)
    .fork()
    .tag(1, 2)
    .bytes(Buffer.from(tid(1), 'hex'))
    .tag(2, 2)
    .bytes(Buffer.from(sid(1), 'hex'))
    .tag(5, 2)
    .string('write')
    .tag(7, 1)
    .fixed64('1700000000000000001')
    .tag(8, 1)
    .fixed64('1700000000000000041');
  extra(w);
  w.join();
  if (invalid) w.tag(2, 2).bytes(new Uint8Array());
  return w.join().join().finish();
}
test('binary and JSON replay share identities, nanosecond timestamps and one durable receipt', async (t) => {
  const w = workspace(t),
    server = await startWorkbench({ root: w.root, db: ':memory:', port: 0 });
  t.after(() => server.close());
  const url = server.origin + '/v1/traces';
  const bytes = exportBytes((writer) => writer.tag(120, 2).string('ignored by this receiver'), true);
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': binaryType, 'content-encoding': 'gzip' },
    body: gzipSync(bytes),
  });
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('content-type'), binaryType);
  const result = new BinaryReader(new Uint8Array(await resp.arrayBuffer()));
  assert.deepEqual(result.tag(), [1, 2]);
  const partial = new BinaryReader(result.bytes());
  assert.deepEqual(partial.tag(), [1, 0]);
  assert.equal(String(partial.int64()), '1');
  assert.deepEqual(partial.tag(), [2, 2]);
  assert.match(partial.string(), /Invalid spans/);
  const [row] = server.store.records(tid(1));
  assert.equal(BigInt(row.end) - BigInt(row.start), 40n);
  const replay = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  name: 'write',
                  traceId: tid(1),
                  spanId: sid(1),
                  startTimeUnixNano: '1700000000000000001',
                  endTimeUnixNano: '1700000000000000041',
                },
              ],
            },
          ],
        },
      ],
    }),
  });
  assert.deepEqual(await replay.json(), {});
  assert.equal(server.store.records(tid(1)).length, 1);
  const empty = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': binaryType },
    body: new Uint8Array(),
  });
  assert.equal(empty.status, 200);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);
});
test('invalid, oversized and unsupported binary bodies cannot mutate the archive and return protocol errors', async (t) => {
  const p = workspace(t),
    server = await startWorkbench({ root: p.root, db: ':memory:', port: 0 });
  t.after(() => server.close());
  const url = server.origin + '/v1/traces';
  const many = new BinaryWriter().tag(1, 2).fork().tag(2, 2).fork();
  for (let i = 0; i < 4097; i++) many.tag(2, 2).bytes(new Uint8Array());
  for (const [body, encoding, status, code] of [
    [Uint8Array.of(10, 4, 1), 'identity', 400, 3],
    [many.join().join().finish(), 'identity', 413, 8],
    [gzipSync(Buffer.alloc(exportLimit + 1)), 'gzip', 413, 8],
    [new Uint8Array(), 'br', 415, 3],
  ]) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': binaryType, 'content-encoding': encoding },
      body,
    });
    assert.equal(res.status, status);
    const err = new BinaryReader(new Uint8Array(await res.arrayBuffer()));
    assert.deepEqual(err.tag(), [1, 0]);
    assert.equal(err.int32(), code);
    assert.deepEqual(err.tag(), [2, 2]);
    assert.ok(err.string());
  }
  assert.deepEqual(server.store.features(), []);
});
test('unknown nested metadata does not displace scalar oneof semantics', () => {
  const bytes = exportBytes((w) =>
    w
      .tag(9, 2)
      .fork()
      .tag(1, 2)
      .string('tracecode.feature')
      .tag(2, 2)
      .fork()
      .tag(1, 2)
      .string('old')
      .tag(4, 1)
      .double(9)
      .join()
      .join(),
  );
  const data = decodeTraceBody(bytes, binaryType);
  assert.deepEqual(data.resourceSpans[0].scopeSpans[0].spans[0].attributes, [
    { key: 'tracecode.feature', value: {} },
  ]);
});
test('workflow notifications include only new retained UI roots after the archive commits', (t) => {
  const { store } = memory(t, { maxTraces: 1 });
  const root = span(1, { attributes: [field('tracecode.layer', 'ui')] }),
    newer = span(2, { traceId: tid(2), attributes: [field('tracecode.layer', 'ui')] });
  const saved = store.ingest(pack([root, newer]), { reportUiRoots: true });
  assert.deepEqual(saved.receipt, {});
  assert.deepEqual(saved.roots, [newer]);
  const retry = store.ingest(pack([newer, { ...newer, name: 'conflicting' }, null]), {
    reportUiRoots: true,
  });
  assert.equal(retry.receipt.partialSuccess.rejectedSpans, '2');
  assert.deepEqual(retry.roots, []);
});

test('binary projection accepts reordered fields and discards unrelated attribute values', () => {
  const bytes = exportBytes((w) => {
    for (const [key, value] of [
      ['customer.email', 'private-address'],
      ['tracecode.feature', 'checkout'],
    ]) {
      w.tag(9, 2).fork().tag(2, 2).fork().tag(1, 2).string(value).join().tag(1, 2).string(key).join();
    }
  });
  const obj = decodeTraceBody(bytes, binaryType);
  assert.deepEqual(obj.resourceSpans[0].scopeSpans[0].spans[0].attributes, [
    { key: 'tracecode.feature', value: { stringValue: 'checkout' } },
  ]);
  assert.doesNotMatch(JSON.stringify(obj), /private-address/);
});
