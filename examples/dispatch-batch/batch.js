import { createServer } from 'node:http';
import { once } from 'node:events';
import { createNodeTracer } from '../../sdk/node.js';

async function enqueue(tracer, queue) {
  return tracer.span(
    { name: 'Queue parcel', kind: 'producer', feature: 'example.parcel.enqueue' },
    (ctx) => {
      const reference = { traceId: ctx.traceId, spanId: ctx.spanId };
      queue.push(reference);
      return reference;
    },
  );
}

async function deliver(worker, url, queue) {
  const messages = queue.splice(0);
  return worker.span(
    {
      name: 'Run delivery cycle',
      kind: 'consumer',
      links: messages,
      attributes: { 'messaging.batch.message_count': messages.length },
      feature: 'example.parcel.delivery',
    },
    async (ctx) => {
      const response = await worker.fetch(
        url,
        { method: 'POST', body: JSON.stringify({ parcels: messages.length }) },
        { name: 'POST delivery batch', links: messages },
      );
      await response.text();
      if (response.status !== 503) throw new Error('The example carrier should report HTTP 503.');
      queue.push(...messages);
      return ctx.traceId;
    },
  );
}

// The requests and queue run locally. The carrier deliberately returns 503 so
// the worker reschedules the batch and its outer scheduling operation succeeds.
export async function recordBatchExample(origin, root) {
  const endpoint = origin + '/v1/traces';
  const producer = createNodeTracer({ service: 'parcel-api', root, endpoint });
  const worker = createNodeTracer({ service: 'parcel-worker', root, endpoint });
  const carrier = createServer((req, res) => {
    req.resume();
    res.writeHead(503);
    res.end();
  });
  const ready = once(carrier, 'listening');
  carrier.listen(0, '127.0.0.1');
  await ready;
  try {
    const queue = [];
    const producers = [await enqueue(producer, queue), await enqueue(producer, queue)];
    const traceId = await deliver(
      worker,
      'http://127.0.0.1:' + carrier.address().port + '/batch',
      queue,
    );
    for (const tracer of [worker, producer]) {
      const stats = await tracer.flush();
      if (stats.dropped) throw new Error('Example export was incomplete.');
    }
    const url = new URL('/api/query/search_spans', origin);
    url.search = new URLSearchParams({ traceId, service: 'parcel-worker', httpStatus: '503' });
    const response = await fetch(url);
    if (!response.ok) throw new Error('Example search returned HTTP ' + response.status);
    const { spans } = await response.json();
    if (spans.length !== 1 || queue.length !== 2)
      throw new Error('Could not verify the retry and its recorded HTTP operation.');
    return { traceId, spanId: spans[0].spanId, producers };
  } finally {
    await new Promise((resolve) => carrier.close(resolve));
  }
}
