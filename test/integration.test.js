import { OTLPTraceExporter as ProtobufExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ROOT_CONTEXT, trace as otelTrace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { TracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startWorkbench } from '../lib/server.js';
import { remoteQuery } from '../lib/queries.js';
import { createNodeTracer } from '../sdk/node.js';
import { readParent } from '../sdk/wire.js';
import { workspace, field, pack, span, tid, sid } from './fixtures.js';

async function running(t, opts) {
  const files = workspace(t);
  const app = await startWorkbench({ root: files.root, db: ':memory:', port: 0, ...opts });
  t.after(() => app.close());
  return { ...files, ...app, endpoint: app.origin + '/v1/traces' };
}

test('accepts JSON and gzip with partial success and restricts browser origins to the ingest endpoint', async (t) => {
  const { endpoint, origin } = await running(t, { allowOrigins: ['http://localhost:5173'] });
  const headers = {
    'content-type': 'application/json',
    'content-encoding': 'gzip',
    origin: 'http://localhost:5173',
  };
  const result = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: gzipSync(JSON.stringify(pack([span(1), span(2, { name: '' })]))),
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('access-control-allow-origin'), headers.origin);
  assert.equal((await result.json()).partialSuccess.rejectedSpans, '1');
  assert.equal(
    (await fetch(origin + '/api/query/list_features', { headers: { origin: headers.origin } })).status,
    403,
  );
  assert.equal(
    (await fetch(endpoint, { method: 'OPTIONS', headers: { origin: headers.origin } })).status,
    204,
  );
  assert.equal(
    (await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }))
      .status,
    415,
  );
  assert.equal(
    (
      await fetch(endpoint, {
        method: 'POST',
        headers,
        body: gzipSync('x'.repeat(2 * 1024 * 1024 + 1)),
      })
    ).status,
    413,
  );
  assert.equal(
    (
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
    ).status,
    400,
  );
  assert.equal((await fetch(origin + '/api/query/list_traces?limit=1&limit=2')).status, 400);
  assert.equal((await fetch(origin + '/health')).status, 200);
});

for (const [format, Exporter, compression] of [
  ['JSON', OTLPTraceExporter, 'none'],
  ['protobuf with gzip', ProtobufExporter, 'gzip'],
])
  test(
    'official OpenTelemetry SDK retains parents, links, errors and source using ' + format,
    async (t) => {
      const { endpoint, origin, write } = await running(t);
      write('src/prices.ts', 'export function price() { return 8; }');
      const exporter = new Exporter({ url: endpoint, compression });
      const provider = new TracerProvider({
        resource: resourceFromAttributes({
          'service.name': 'third-party',
          'service.version': '2.0',
          'service.instance.id': 'interop-instance',
          'service.namespace': 'commerce',
        }),
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      });
      try {
        const tracer = provider.getTracer('interop');
        const queued = tracer.startSpan('Queue update', { kind: 3 });
        queued.end();
        const root = tracer.startSpan('reprice', {
          attributes: { 'tracecode.feature': 'cart.reprice' },
        });
        const consumer = tracer.startSpan('Reprice message', {
          kind: 4,
          links: [{ context: queued.spanContext() }],
          attributes: { 'messaging.batch.message_count': 2 },
        });
        consumer.end();
        const child = tracer.startSpan(
          'SELECT rates',
          {
            kind: 2,
            links: [{ context: queued.spanContext() }],
            attributes: {
              'http.response.status_code': 503,
              'error.type': 'RetryLater',
              'db.system.name': 'sqlite',
              'db.operation.name': 'SELECT',
              'code.file.path': 'src/prices.ts',
              'code.line.number': 1,
            },
          },
          otelTrace.setSpan(ROOT_CONTEXT, root),
        );
        child.recordException({ name: 'RetryLater', message: 'private upstream explanation' });
        child.setStatus({ code: 2 });
        child.end();
        root.end();
        await provider.forceFlush();
        const work = await remoteQuery(origin, 'get_linked_execution', {
          traceId: queued.spanContext().traceId,
          spanId: queued.spanContext().spanId,
        });
        assert.equal(work.workers[0].consumer.spanId, consumer.spanContext().spanId);
        assert.equal(work.otherReferences, 1);
        assert.ok(work.workers[0].reasons.includes('consumer reported 2 messages'));
        const stored = await remoteQuery(origin, 'get_trace', {
          traceId: consumer.spanContext().traceId,
        });
        assert.match(stored.spans[0].clockId, /^[a-f0-9]{64}$/);
        assert.doesNotMatch(JSON.stringify(stored), /interop-instance/);
        const data = await remoteQuery(origin, 'get_trace', { traceId: root.spanContext().traceId });
        assert.equal(data.spans.length, 2);
        const db = data.spans.find((s) => s.layer === 'database');
        assert.equal(db.parentId, root.spanContext().spanId);
        assert.equal(db.source.symbol, 'price');
        assert.equal(db.version, '2.0');
        assert.equal(db.featureContext, 'cart.reprice');
        const [hit] = (
          await remoteQuery(origin, 'search_spans', {
            service: 'third-party',
            feature: 'cart.reprice',
            httpStatus: 503,
            status: 'error',
          })
        ).spans;
        assert.equal(hit.spanId, child.spanContext().spanId);
        assert.deepEqual(hit.exceptionTypes, ['RetryLater']);
        const links = await remoteQuery(origin, 'get_span_links', {
          traceId: data.traceId,
          spanId: db.spanId,
        });
        assert.equal(links.links[0].traceId, queued.spanContext().traceId);
        assert.equal(links.links[0].availability, 'retained');
        assert.doesNotMatch(JSON.stringify(data), /private upstream explanation/);
      } finally {
        await provider.shutdown();
      }
    },
  );

test('Node context survives overlapping async work, supports parent sampling and preserves exceptions', async (t) => {
  const { endpoint, store } = await running(t),
    tracer = createNodeTracer({ service: 'node', endpoint });
  const run = async (n) =>
    tracer.incoming(undefined, { name: 'root', feature: 'f' + n }, async (root) => {
      await new Promise((resolve) => setTimeout(resolve, n));
      return tracer.span({ name: 'child' }, (ctx) => {
        assert.equal(ctx.traceId, root.traceId);
        return ctx.traceId;
      });
    });
  const [a, b] = await Promise.all([run(4), run(1)]);
  assert.notEqual(a, b);
  const failure = new Error('private business error');
  await assert.rejects(
    tracer.span({ name: 'failed' }, () => {
      throw failure;
    }),
    (e) => e === failure,
  );
  await tracer.incoming('00-' + tid(12) + '-' + sid(14) + '-00', { name: 'unsampled' }, () => 8);
  assert.equal((await tracer.flush()).sent, 5);
  for (const id of [a, b]) {
    const rows = store.records(id),
      child = rows.find((s) => s.name === 'child');
    assert.equal(child.parentId, rows.find((s) => s.name === 'root').spanId);
  }
  assert.throws(() => store.records(tid(12)), /not found/);
  assert.equal(readParent('00-' + tid(0) + '-' + sid(14) + '-01'), undefined);
  assert.equal(readParent('00-' + tid(8) + '-' + sid(14) + '-01-extra'), undefined);
});

test('exporter failures retain application results and expose drop statistics', async () => {
  const errors = [],
    tracer = createNodeTracer({
      service: 'offline',
      endpoint: 'http://127.0.0.1:1/v1/traces',
      onExportError: (e) => errors.push(e),
    });
  assert.equal(await tracer.span({ name: 'business operation' }, () => 41), 41);
  assert.deepEqual(await tracer.flush(), { sent: 0, dropped: 1 });
  assert.equal(errors.length, 1);
});

test('official MCP client discovers read-only tools and receives the same structured context as the HTTP query', async (t) => {
  const { store, origin, write } = await running(t);
  write('example.ts', 'export function processItem() { return 4; }');
  store.ingest(
    pack([
      span(1, {
        links: [{ traceId: tid(2), spanId: sid(1) }],
        attributes: [
          field('tracecode.feature', 'process'),
          field('http.response.status_code', 503),
          field('code.file.path', 'example.ts'),
          field('code.line.number', 1),
        ],
      }),
    ]),
  );
  const client = new Client({ name: 'tracecode-integration-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../bin/tracecode.js', import.meta.url)), 'mcp', '--url', origin],
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 13);
    assert.ok(tools.some((tool) => tool.name === 'investigate_trace'));
    assert.ok(tools.every((x) => x.annotations.readOnlyHint));
    for (const [name, args] of [
      ['search_spans', { feature: 'process', httpStatus: 503 }],
      ['get_span_links', { traceId: tid(1), spanId: sid(1) }],
    ]) {
      const item = await client.callTool({ name, arguments: args });
      assert.deepEqual(item.structuredContent, await remoteQuery(origin, name, args));
      if (name === 'search_spans') assert.equal(item.structuredContent.spans[0].spanId, sid(1));
      else assert.equal(item.structuredContent.links[0].availability, 'trace-missing');
    }
    store.ingest(
      pack([
        span(20, { kind: 4 }),
        span(21, { kind: 5, traceId: tid(6), links: [{ traceId: tid(1), spanId: sid(20) }] }),
      ]),
    );
    const producer = { traceId: tid(1), spanId: sid(20) };
    const related = await client.callTool({ name: 'get_linked_execution', arguments: producer });
    assert.deepEqual(
      related.structuredContent,
      await remoteQuery(origin, 'get_linked_execution', producer),
    );
    assert.equal(related.structuredContent.workers[0].consumer.traceId, tid(6));
    const timingArgs = { traceId: tid(1), timingSpanId: sid(1) };
    const scoped = await client.callTool({ name: 'investigate_trace', arguments: timingArgs });
    assert.deepEqual(
      scoped.structuredContent,
      await remoteQuery(origin, 'investigate_trace', timingArgs),
    );
    assert.equal(scoped.structuredContent.timingSpanId, sid(1));
    const investigation = await client.callTool({
      name: 'investigate_trace',
      arguments: { traceId: tid(1) },
    });
    assert.deepEqual(
      investigation.structuredContent,
      await remoteQuery(origin, 'investigate_trace', { traceId: tid(1) }),
    );
    const args = { traceId: tid(1), spanId: sid(1), maxChars: 1500 };
    const response = await client.callTool({ name: 'get_context', arguments: args });
    assert.equal(response.isError, undefined);
    assert.deepEqual(response.structuredContent, await remoteQuery(origin, 'get_context', args));
    assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
    assert.equal(
      (await client.callTool({ name: 'get_trace', arguments: { traceId: tid(99) } })).isError,
      true,
    );
  } finally {
    await client.close();
  }
});
