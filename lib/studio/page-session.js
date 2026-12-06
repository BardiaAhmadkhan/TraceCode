import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fromProject, toProject, sessionActions } from './session-protocol.js';

const secret = () => randomBytes(24).toString('hex');
const assets = new Map([
  ['/session.js', new URL('../../web/studio/session-window.js', import.meta.url)],
  ['/protocol.js', new URL('./session-protocol.js', import.meta.url)],
  ['/pages.js', new URL('../../web/studio/page-navigator.js', import.meta.url)],
  ['/page-address.js', new URL('./page-address.js', import.meta.url)],
  ['/pages.css', new URL('../../web/studio/pages.css', import.meta.url)],
  ['/session.css', new URL('../../web/studio/session-window.css', import.meta.url)],
  ['/mark.svg', new URL('../../web/mark.svg', import.meta.url)],
]);
const channel = () => ({
  key: secret(),
  client: null,
  last: 0,
  next: 0,
  queue: [],
  bytes: 0,
  wait: null,
  expiry: null,
});
export function createPageSession(origin, management, readPages, readGuide) {
  const app = new URL(origin);
  const room = new URL(origin);
  room.hostname = 'view.' + app.hostname;
  const roles = { dock: channel(), window: channel() };
  const urls = Object.fromEntries(
    Object.entries(roles).map(([k, v]) => [k, room.origin + '/' + k + '#' + v.key]),
  );
  let closed = false;
  function enqueue(peer, message) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (peer.bytes + bytes > 2 * 1024 * 1024 || peer.queue.length >= 1024) {
      peer.queue = [];
      peer.bytes = 0;
      peer.queue.push({ n: ++peer.next, bytes: 0, message: { type: 'tracecode.session-gap' } });
    }
    peer.queue.push({ n: ++peer.next, bytes, message });
    peer.bytes += bytes;
    peer.wait?.();
  }
  function departed(role) {
    const lane = roles[role],
      peer = roles[role === 'dock' ? 'window' : 'dock'];
    clearTimeout(lane.expiry);
    lane.client = null;
    lane.wait?.();
    lane.queue = [];
    lane.bytes = 0;
    if (peer.client) enqueue(peer, { type: 'tracecode.session-left', role });
  }
  function touch(role) {
    const lane = roles[role];
    clearTimeout(lane.expiry);
    lane.expiry = setTimeout(() => departed(role), 55000);
    lane.expiry.unref?.();
  }
  function close() {
    closed = true;
    for (const lane of Object.values(roles)) {
      clearTimeout(lane.expiry);
      lane.wait?.();
      lane.queue = [];
      lane.bytes = 0;
      lane.client = null;
    }
  }
  async function handle(req, res, url, readBody) {
    const json = (status, data) => {
      if (!res.destroyed) {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(data));
      }
    };
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cross-origin-opener-policy', 'same-origin');
    res.setHeader(
      'cross-origin-resource-policy',
      url.pathname === '/dock' ? 'cross-origin' : 'same-origin',
    );
    res.setHeader('cross-origin-embedder-policy', 'require-corp');
    res.setHeader(
      'content-security-policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-src " +
        origin +
        '; frame-ancestors ' +
        (url.pathname === '/dock' ? management : "'none'") +
        "; base-uri 'none'; form-action 'none'",
    );
    if (req.method === 'GET' && ['/window', '/dock'].includes(url.pathname)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL('../../web/studio/session-window.html', import.meta.url)));
    }
    if (req.method === 'GET' && assets.has(url.pathname)) {
      res.writeHead(200, {
        'content-type': url.pathname.endsWith('.css')
          ? 'text/css'
          : url.pathname.endsWith('.svg')
            ? 'image/svg+xml'
            : 'text/javascript',
      });
      return res.end(await readFile(assets.get(url.pathname)));
    }
    // The sibling window shares the application's site for browser session policy,
    // but it has a separate origin. The channel never authenticates with cookies.
    if (
      closed ||
      req.method !== 'POST' ||
      url.pathname !== '/channel' ||
      req.headers.origin !== room.origin ||
      req.headers['content-type']?.split(';')[0] !== 'application/json'
    )
      return json(403, { error: 'This session is unavailable.' });
    const role = req.headers['x-tracecode-role'];
    if (!['dock', 'window'].includes(role) || req.headers['x-tracecode-channel'] !== roles[role].key)
      return json(403, { error: 'Reopen this window from TraceCode.' });
    let body;
    try {
      body = JSON.parse(await readBody(req, 256 * 1024));
    } catch {
      return json(400, { error: 'Invalid session message.' });
    }
    const lane = roles[role],
      peer = roles[role === 'dock' ? 'window' : 'dock'];
    if (!body || typeof body.client !== 'string' || !/^[-a-f0-9]{36}$/.test(body.client))
      return json(400, { error: 'Invalid window identity.' });
    if (body.action === 'join') {
      if (lane.client !== body.client) {
        if (lane.client) departed(role);
        lane.client = body.client;
        lane.last = 0;
      }
      touch(role);
      enqueue(peer, { type: 'tracecode.session-connected', role });
      return json(200, { app: origin, management, peer: !!peer.client });
    }
    if (lane.client !== body.client)
      return json(409, { error: 'This view was replaced. Reopen it from TraceCode.' });
    touch(role);
    if (body.action === 'guide' && role === 'window')
      return json(200, { available: !!(await readGuide?.()) });
    if (body.action === 'pages' && role === 'window')
      return json(
        200,
        ((await readPages?.()) ?? []).map(({ path, label, pattern, file }) => ({
          path,
          label,
          pattern,
          hasSource: !!file,
        })),
      );
    if (body.action === 'leave') {
      departed(role);
      return json(200, {});
    }
    if (body.action === 'send') {
      if (
        !Number.isSafeInteger(body.sequence) ||
        body.sequence < 1 ||
        !Array.isArray(body.messages) ||
        body.messages.length > 100
      )
        return json(400, { error: 'Invalid message batch.' });
      if (body.sequence <= lane.last) return json(200, {});
      if (body.sequence !== lane.last + 1)
        return json(409, { error: 'Session delivery was interrupted.' });
      for (const m of body.messages) {
        const ok =
          role === 'dock'
            ? toProject.has(m?.type) ||
              m?.type === 'tracecode.session-tools' ||
              m?.type === 'tracecode.session-config' ||
              m?.type === 'tracecode.session-handoff'
            : fromProject.has(m?.type) ||
              m?.type === 'tracecode.session-guide' ||
              (m?.type === 'tracecode.session-source' &&
                typeof m.path === 'string' &&
                m.path.length <= 1536) ||
              (m?.type === 'tracecode.session-action' && sessionActions.includes(m.action)) ||
              m?.type === 'tracecode.session-load';
        if (!ok && m?.type !== 'tracecode.session-gap')
          return json(400, { error: 'Unknown session action.' });
      }
      if (peer.client) for (const m of body.messages) enqueue(peer, m);
      lane.last = body.sequence;
      return json(200, {});
    }
    if (
      body.action !== 'read' ||
      !Number.isSafeInteger(body.after) ||
      body.after < 0 ||
      body.after > lane.next
    )
      return json(400, { error: 'Invalid delivery cursor.' });
    while (lane.queue.length && lane.queue[0].n <= body.after) lane.bytes -= lane.queue.shift().bytes;
    if (!lane.queue.length) {
      await new Promise((resolve) => {
        lane.wait?.();
        const done = () => {
          clearTimeout(timer);
          res.off('close', done);
          if (lane.wait === done) lane.wait = null;
          resolve();
        };
        const timer = setTimeout(done, 18000);
        lane.wait = done;
        res.once('close', done);
      });
    }
    if (closed || lane.client !== body.client)
      return json(410, { error: 'The project session has ended.' });
    const messages = lane.queue.slice(0, 96);
    return json(200, {
      messages: messages.map((x) => x.message),
      after: messages.at(-1)?.n ?? body.after,
    });
  }
  return {
    urls,
    origin: room.origin,
    host: room.host,
    handle,
    close,
    allows: (url) => !closed && url.href === urls.window,
  };
}
