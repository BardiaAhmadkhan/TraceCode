import assert from 'node:assert/strict';
import { request } from 'node:http';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
const { values } = parseArgs({
  options: { baseline: { type: 'string' }, product: { type: 'string' }, out: { type: 'string' } },
});
const source = values.product ?? fileURLToPath(new URL('..', import.meta.url));
async function check(root, reference) {
  const load = (f) => import(pathToFileURL(path.resolve(root, f)));
  const { EndpointStartup, endpointKey } = await load('lib/studio/project-endpoints.js'),
    { startPreview } = await load('lib/studio/preview.js');
  const link = {
    id: 'orders',
    entry: 'api.yml',
    service: 'orders',
    internalPort: 8011,
    key: endpointKey('orders', 'orders', 8011),
    routes: [{ origin: 'http://localhost:18011', port: 18011, prefix: '/draft' }],
  };
  const startup = new EndpointStartup([link]);
  let ready = false;
  const writes = [];
  const bridge = {
    request: async (method, route, headers, bytes) => {
      writes.push({ method, route, body: bytes.toString() });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"accepted":true}'),
      };
    },
  };
  const preview = await startPreview(
    {
      target: { adapter: 'static', companion: link },
      snapshot: { files: new Map() },
      signal: new AbortController().signal,
      startup,
      endpoints: new Map([[link.key, { bridge }]]),
      serviceState: () => ({ status: ready ? 'running' : 'queued' }),
    },
    'http://127.0.0.1:40122',
  );
  const url = new URL(preview.origin),
    started = performance.now();
  const reply = new Promise((resolve, reject) => {
    const q = request(
      {
        host: '127.0.0.1',
        port: url.port,
        path: '/.tracecode/services/' + link.key + '/draft',
        method: 'POST',
        headers: { host: url.host, origin: url.origin, 'content-type': 'text/plain' },
      },
      (r) => {
        const body = [];
        r.on('data', (b) => body.push(b));
        r.on('end', () =>
          resolve({
            status: r.statusCode,
            ms: Math.round(performance.now() - started),
            body: Buffer.concat(body).toString(),
          }),
        );
      },
    );
    q.once('error', reject);
    q.end('keep the original draft');
  });
  try {
    // Both releases receive the same real request and the same readiness event
    // 95 seconds later. The candidate also receives the verified scanner transition.
    const result = await Promise.all([
      reply,
      (async () => {
        await delay(1000);
        startup.progress?.('earlier-service', 'scanning');
        await delay(94000);
        ready = true;
        startup.finish(link.key);
      })(),
    ]).then(([r]) => r);
    assert.equal(result.status, reference ? 503 : 200);
    assert.deepEqual(
      writes,
      reference ? [] : [{ method: 'POST', route: '/draft', body: 'keep the original draft' }],
    );
    return { status: result.status, responseMs: result.ms, upstreamWrites: writes.length };
  } finally {
    startup.close();
    await preview.close();
  }
}
const [baseline, candidate] = await Promise.all([
  values.baseline ? check(values.baseline, true) : null,
  check(source, false),
]);
const result = { readinessDelayMs: 95000, baseline, candidate };
if (values.out) await writeFile(values.out, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
