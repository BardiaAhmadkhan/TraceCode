const http = require('node:http');
const readline = require('node:readline');
const net = require('node:net'),
  sockets = new Map();
const max = 64 * 1024 * 1024;
let port = Number(process.argv[1]),
  host = '127.0.0.1';
const observed = new Map(),
  receipts = new Map();
let nextReceipt = 0;
const pendingExports = new Map();
let bufferedExports = 0;
const exportMax = 2 * 1024 * 1024;
function collectExport(req, res) {
  const type = (req.headers['content-type'] ?? 'application/json')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  const encoding = (req.headers['content-encoding'] ?? 'identity').toLowerCase().trim();
  const key = ++nextReceipt,
    chunks = [];
  let count = 0,
    done = false,
    timer;
  function close() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    pendingExports.delete(key);
    bufferedExports -= count;
    chunks.length = 0;
  }
  function finish(status, mime, bytes) {
    if (done) return;
    close();
    if (!res.destroyed) {
      if (status === 429 || status === 503) res.setHeader('retry-after', '1');
      res.writeHead(status, { 'content-type': mime });
      res.end(bytes);
    }
  }
  function reject(status, code, message) {
    // The bridge is delivered without dependencies. These fixed ASCII messages
    // fit a one-byte length in google.rpc.Status; normal replies come from the host.
    const binary = type === 'application/x-protobuf',
      b = Buffer.from(message);
    finish(
      status,
      binary ? type : 'application/json',
      binary
        ? Buffer.concat([Buffer.from([8, code, 18, b.length]), b])
        : JSON.stringify({ code, message }),
    );
  }
  if (
    !['application/json', 'application/x-protobuf'].includes(type) ||
    !['identity', 'gzip'].includes(encoding)
  ) {
    reject(415, 3, 'Unsupported trace export format.');
    req.resume();
    return;
  }
  if (pendingExports.size >= 32 || process.stdout.writableLength > 4 * 1024 * 1024) {
    reject(429, 8, 'Trace collector is busy.');
    req.resume();
    return;
  }
  pendingExports.set(key, (m) => finish(m.status, m.type, Buffer.from(m.body, 'base64')));
  timer = setTimeout(() => reject(503, 14, 'Trace archive did not acknowledge the export.'), 15000);
  res.once('close', close);
  req.on('error', close);
  req.on('data', (chunk) => {
    if (done) return;
    if (count + chunk.length > exportMax) {
      reject(413, 8, 'Trace export is too large.');
      return;
    }
    if (bufferedExports + chunk.length > 8 * exportMax) {
      reject(429, 8, 'Trace collector is busy.');
      return;
    }
    count += chunk.length;
    bufferedExports += chunk.length;
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (done) return;
    send({
      exportId: key,
      exportTrace: { type, encoding, body: Buffer.concat(chunks, count).toString('base64') },
    });
    chunks.length = 0;
  });
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
const collector = http.createServer((req, res) => {
  const listener = req.url === '/.tracecode/listener' && process.env.TRACECODE_PRIVATE_NETWORK !== '1';
  const flet = req.url === '/.tracecode/flet-trace' && process.env.TRACECODE_PRIVATE_NETWORK !== '1';
  if (req.method !== 'POST' || (!listener && !flet && req.url !== '/v1/traces')) {
    res.writeHead(404);
    return res.end();
  }
  if (!listener && !flet) {
    collectExport(req, res);
    return;
  }
  let size = 0;
  const chunks = [];
  req.on('data', (b) => {
    size += b.length;
    if (size <= 2 * 1024 * 1024) chunks.push(b);
  });
  req.on('end', () => {
    try {
      if (size > 2 * 1024 * 1024) throw Error();
      const payload = JSON.parse(Buffer.concat(chunks));
      if (listener) {
        if (
          !Number.isInteger(payload.port) ||
          payload.port < 1 ||
          payload.port > 65535 ||
          payload.port === 4318 ||
          !['127.0.0.1', '::1'].includes(payload.host) ||
          observed.size >= 16
        )
          throw Error();
        const key = JSON.stringify([payload.host, payload.port]);
        observed.set(key, payload);
        send({ listening: payload });
      } else {
        if (receipts.size >= 64) {
          res.writeHead(429);
          res.end();
          return;
        }
        const key = ++nextReceipt;
        const done = (ok) => {
          clearTimeout(timer);
          receipts.delete(key);
          if (!res.destroyed) {
            res.writeHead(ok ? 200 : 503);
            res.end();
          }
        };
        const timer = setTimeout(() => done(false), 4000);
        receipts.set(key, done);
        send({ telemetry: payload, receipt: key });
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
});
if (process.env.TRACECODE_BRIDGE_HTTP_ONLY === '1') send({ ready: true });
else
  collector.listen(4318, process.env.TRACECODE_PRIVATE_NETWORK === '1' ? '0.0.0.0' : '127.0.0.1', () =>
    send({ ready: true }),
  );
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (Number.isSafeInteger(m.exportReply)) {
    pendingExports.get(m.exportReply)?.(m);
    return;
  }
  if (process.env.TRACECODE_COLLECTOR_ONLY === '1') return;
  if (Number.isSafeInteger(m.recorded)) {
    receipts.get(m.recorded)?.(m.ok === true);
    return;
  }
  if (m.useListener) {
    const tuple = observed.get(m.useListener);
    if (tuple) {
      port = tuple.port;
      host = tuple.host;
    }
    return;
  }
  if (m.socket) {
    if (m.socket === 'open' && sockets.size < 8 && !sockets.has(m.id)) {
      const sock = net.connect(port, host);
      sockets.set(m.id, sock);
      sock.on('connect', () => {
        const h = [
          'GET ' + m.path + ' HTTP/1.1',
          'Host: ' + (host === '::1' ? '[::1]' : host) + ':' + port,
          'Origin: http://' + (host === '::1' ? '[::1]' : host) + ':' + port,
          'Connection: Upgrade',
          'Upgrade: websocket',
        ];
        for (const [k, v] of Object.entries(m.headers))
          if (
            /^sec-websocket-(?:key|version|protocol|extensions)$|^cookie$/i.test(k) &&
            typeof v === 'string' &&
            !/[\r\n]/.test(v)
          )
            h.push(k + ': ' + v);
        sock.write(h.join('\r\n') + '\r\n\r\n');
        if (m.head) sock.write(Buffer.from(m.head, 'base64'));
      });
      sock.on('data', (buf) => {
        if (process.stdout.writableLength > 2 * 1024 * 1024) {
          sock.destroy();
          return;
        }
        send({ socket: 'data', id: m.id, data: buf.toString('base64') });
      });
      sock.on('error', () => sock.destroy());
      sock.on('close', () => {
        sockets.delete(m.id);
        send({ socket: 'close', id: m.id });
      });
    } else if (m.socket === 'data') {
      const sock = sockets.get(m.id);
      if (sock) {
        if (sock.writableLength > 2 * 1024 * 1024) sock.destroy();
        else sock.write(Buffer.from(m.data, 'base64'));
      }
    } else if (m.socket === 'close') sockets.get(m.id)?.destroy();
    return;
  }
  // The gateway verifies the browser's exact preview origin before setting this header.
  // Use the local effective origin so framework CSRF checks see the same host as the request.
  if (
    typeof m.headers?.origin === 'string' &&
    /^http:\/\/p-[a-f0-9]{20}\.localhost:\d+$/.test(m.headers.origin)
  )
    m.headers.origin = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
  const r = http.request({ host, port, path: m.path, method: m.method, headers: m.headers }, (res) => {
    if (res.headers.location) {
      try {
        const upstream = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
        const dest = new URL(res.headers.location, new URL(m.path, upstream));
        if (
          dest.protocol === 'http:' &&
          !dest.username &&
          !dest.password &&
          Number(dest.port || 80) === port &&
          [host, 'localhost', '127.0.0.1', '[::1]'].includes(dest.hostname) &&
          !dest.pathname.startsWith('//')
        )
          res.headers.location = dest.pathname + dest.search + dest.hash;
      } catch {
        /* The gateway handles an unrecognized redirect without contacting it. */
      }
    }
    if (m.probe === 'headers') {
      send({ id: m.id, status: res.statusCode, headers: res.headers });
      res.destroy();
      return;
    }
    const limit = m.probe === 'catalog' ? 512 * 1024 : max;
    const chunks = [];
    let size = 0;
    res.on('data', (b) => {
      size += b.length;
      if (size > limit) res.destroy(new Error('Preview response exceeds its size limit.'));
      else chunks.push(b);
    });
    res.on('error', (e) => send({ id: m.id, error: e.message }));
    res.on('end', () =>
      send({
        id: m.id,
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('base64'),
      }),
    );
  });
  r.on('error', (e) => send({ id: m.id, error: e.code ?? e.message }));
  const headerBudget =
    m.probe === 'headers' && Number.isInteger(m.headerTimeout)
      ? Math.min(115000, Math.max(25000, m.headerTimeout))
      : 25000;
  r.setTimeout(headerBudget, () => r.destroy(new Error('Preview request timed out.')));
  r.end(m.body ? Buffer.from(m.body, 'base64') : undefined);
});
