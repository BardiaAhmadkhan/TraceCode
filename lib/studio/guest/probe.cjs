// Loaded only into the selected project's isolated Node process.
const http = require('node:http');
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomBytes } = require('node:crypto');
const scope = new AsyncLocalStorage();
const field = (key, value) => ({
  key,
  value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
});
const now = () =>
  String(BigInt(Math.round(performance.timeOrigin * 1000 + performance.now() * 1000)) * 1000n);
const sid = () => randomBytes(8).toString('hex');
const original = http.Server.prototype.emit;
require('./sqlite.cjs')(scope, field, sid, now);
const peerNames = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  ...(process.env.TRACECODE_STUDIO_PEERS ?? '').split(',').filter(Boolean),
]);
const nativeFetch = globalThis.fetch;
if (nativeFetch)
  globalThis.fetch = async function (input, init) {
    const ctx = scope.getStore();
    if (!ctx || ctx.closed || ctx.spans.length >= 128) return nativeFetch(input, init);
    const req = new Request(input, init);
    if (!peerNames.has(new URL(req.url).hostname) || req.headers.has('traceparent'))
      return nativeFetch(req);
    const id = sid(),
      started = now(),
      headers = new Headers(req.headers);
    headers.set('traceparent', '00-' + ctx.traceId + '-' + id + '-01');
    let code = 0;
    try {
      const response = await nativeFetch(new Request(req, { headers }));
      code = response.status;
      return response;
    } finally {
      if (!ctx.closed)
        ctx.spans.push({
          traceId: ctx.traceId,
          spanId: id,
          parentSpanId: ctx.id,
          name: req.method + ' downstream request',
          kind: 3,
          startTimeUnixNano: started,
          endTimeUnixNano: now(),
          status: { code: code === 0 || code >= 400 ? 2 : 0 },
          attributes: [
            field('tracecode.layer', 'http'),
            ...(code ? [field('http.response.status_code', code)] : []),
          ],
        });
    }
  };
const instance = randomBytes(16).toString('hex');
function exportSpans(spans) {
  const data = JSON.stringify({
    resourceSpans: [
      {
        resource: {
          attributes: [
            field('service.name', process.env.TRACECODE_STUDIO_SERVICE ?? 'project.server'),
            field('service.instance.id', instance),
          ],
        },
        scopeSpans: [{ spans }],
      },
    ],
  });
  const req = http.request(
    {
      host: process.env.TRACECODE_STUDIO_COLLECTOR ?? '127.0.0.1',
      port: 4318,
      path: '/v1/traces',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    },
    (r) => r.resume(),
  );
  req.on('error', () => {});
  req.setTimeout(1500, () => req.destroy());
  req.end(data);
}
globalThis[Symbol.for('tracecode.studio.entry')] = function (entry) {
  const ctx = scope.getStore();
  if (!ctx || ctx.closed || ctx.spans.length >= 128) return;
  const [file, line, column, name, hash] = entry,
    at = now();
  ctx.spans.push({
    traceId: ctx.traceId,
    spanId: sid(),
    parentSpanId: ctx.id,
    name: 'Entered ' + name,
    kind: 1,
    startTimeUnixNano: at,
    endTimeUnixNano: at,
    attributes: [
      field('code.file.path', file),
      field('code.line.number', line),
      field('code.column.number', column),
      field('code.function.name', name),
      field('tracecode.source.sha256', hash),
      field('tracecode.layer', 'server'),
    ],
  });
};
http.Server.prototype.emit = function (type, ...args) {
  if (type === 'listening' && process.env.TRACECODE_STUDIO_OBSERVE_PORT === '1') {
    const address = this.address();
    if (
      address &&
      typeof address === 'object' &&
      ['127.0.0.1', '0.0.0.0', '::1', '::'].includes(address.address)
    ) {
      const message = JSON.stringify({
        port: address.port,
        host: address.family === 'IPv6' ? '::1' : '127.0.0.1',
      });
      const req = http.request(
        { host: '127.0.0.1', port: 4318, method: 'POST', path: '/.tracecode/listener' },
        (res) => res.resume(),
      );
      req.on('error', () => {});
      req.setTimeout(1500, () => req.destroy());
      req.end(message);
    }
  }
  if (type !== 'request') return original.call(this, type, ...args);
  const [req, res] = args;
  const p = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(req.headers.traceparent ?? '');
  if (!p || /^0+$/.test(p[1]) || /^0+$/.test(p[2])) return original.call(this, type, ...args);
  const ctx = { traceId: p[1], id: sid(), spans: [], closed: false },
    started = now();
  const finish = () => {
    if (ctx.closed) return;
    ctx.closed = true;
    exportSpans([
      {
        traceId: p[1],
        spanId: ctx.id,
        parentSpanId: p[2],
        name: req.method + ' request',
        kind: 2,
        startTimeUnixNano: started,
        endTimeUnixNano: now(),
        status: { code: res.statusCode >= 500 ? 2 : 0 },
        attributes: [
          field('http.response.status_code', res.statusCode),
          field('tracecode.layer', 'server'),
        ],
      },
      ...ctx.spans,
    ]);
  };
  res.once('finish', finish);
  res.once('close', finish);
  return scope.run(ctx, () => original.call(this, type, ...args));
};
