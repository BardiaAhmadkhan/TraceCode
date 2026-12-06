import { createServer } from 'node:http';
import { createNodeTracer } from '../../sdk/node.js';

export async function startCarrier(endpoint, root) {
  const tracer = createNodeTracer({ service: 'carrier', version: '1.0.0', endpoint, root });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method !== 'GET' || url.pathname !== '/availability') {
        res.writeHead(404);
        res.end();
        return;
      }
      const result = await tracer.incoming(
        req.headers.traceparent,
        { name: 'GET /availability' },
        (ctx) => {
          if (url.searchParams.get('mode') === 'unavailable') {
            ctx.fail();
            return { status: 503, value: { available: false } };
          }
          return { status: 200, value: { deliveryDays: 2 } };
        },
      );
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.value));
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await tracer.flush();
    },
  };
}
