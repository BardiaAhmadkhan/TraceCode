import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  binaryType,
  exportLimit as limit,
  mediaType,
  decodeTraceBody,
  traceReply,
  traceError,
} from './otlp-wire.js';
import { Store } from './store.js';
import { InputError } from './otlp.js';
import { readArguments } from './queries.js';
import { AnalysisReader } from './analysis-reader.js';

const require = createRequire(import.meta.url);
const desktopAssets = new Map([
  ['/studio/terminal.mjs', ['@xterm/xterm/lib/xterm.mjs', 'text/javascript']],
  ['/studio/fit.mjs', ['@xterm/addon-fit/lib/addon-fit.mjs', 'text/javascript']],
  ['/studio/terminal.css', ['@xterm/xterm/css/xterm.css', 'text/css']],
]);
const assets = new Map([
  ['/studio', ['studio/index.html', 'text/html']],
  ...[
    'studio.js',
    'desktop-setup.js',
    'page-navigator.js',
    'preview-pages.js',
    'application-picker.js',
    'schema.js',
    'coding.js',
    'chat-view.js',
    'assistant-prose.js',
    'history-report.js',
    'recent-requests.js',
    'interaction-inspector.js',
    'evidence-space.js',
    'assistant-character.js',
    'reply-wait.js',
    'security-review.js',
    'call-settings.js',
    'change-review.js',
    'version-history.js',
    'preview-picker.js',
    'source-explorer.js',
    'source-library.js',
    'source-reader.js',
    'file-visual.js',
    'workflow-recorder.js',
    'recordings.js',
    'evidence-navigation.js',
    'edit-map.js',
    'style-palette.js',
    'flet-inspector.js',
    'project-inspection.js',
    'comparison-view.js',
    'session-outcome.js',
    'preview-events.js',
    'media-viewer.js',
  ].map((n) => ['/studio/' + n, ['studio/' + n, 'text/javascript']]),
  ['/studio/orbital-survey.png', ['studio/orbital-survey.png', 'image/png']],
  ['/studio/source-links.js', ['../lib/coding/source-links.js', 'text/javascript']],
  ['/studio/selection-attachments.js', ['../lib/coding/selection-attachments.js', 'text/javascript']],
  ['/studio/request-language.js', ['../lib/coding/request-language.js', 'text/javascript']],
  ['/studio/task-intent.js', ['../lib/coding/task-intent.js', 'text/javascript']],
  ['/studio/assistant-desk.js', ['studio/assistant-desk.js', 'text/javascript']],
  ['/studio/conversation.css', ['studio/conversation.css', 'text/css']],
  ['/studio/source-library.css', ['studio/source-library.css', 'text/css']],
  ['/studio/coding.css', ['studio/coding.css', 'text/css']],
  ['/studio/orbit-game.js', ['../examples/studio/orbit/game.js', 'text/javascript']],
  ['/studio/entry-inspector.css', ['studio/entry-inspector.css', 'text/css']],
  ['/studio/page-address.js', ['../lib/studio/page-address.js', 'text/javascript']],
  ['/studio/pages.css', ['studio/pages.css', 'text/css']],
  ['/studio/desktop-setup.css', ['studio/desktop-setup.css', 'text/css']],
  ['/studio/studio.css', ['studio/studio.css', 'text/css']],
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']],
  ...[
    'dom.js',
    'views.js',
    'diagram.js',
    'overview.js',
    'route.js',
    'investigation.js',
    'evidence-paths.js',
    'span-links.js',
  ].map((name) => ['/' + name, [name, 'text/javascript']]),
  ...['instrument-sans.woff2', 'plex-mono.woff2', 'barlow-condensed.woff2'].map((name) => [
    '/fonts/' + name,
    ['fonts/' + name, 'font/woff2'],
  ]),
]);
export function send(res, status, type, body) {
  res.writeHead(status, {
    'content-type':
      type === binaryType || type.startsWith('font/') || type === 'image/png'
        ? type
        : type + '; charset=utf-8',
  });
  res.end(body);
}
export function json(res, status, value) {
  send(res, status, 'application/json', JSON.stringify(value));
}

function body(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        chunks.length = 0;
        reject(new InputError('Request is too large.', 413));
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (total <= limit) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
    req.on('aborted', () => reject(new InputError('Request body aborted.')));
  });
}
export async function startWorkbench({
  root,
  db,
  port = 4319,
  allowOrigins = [],
  maxTraces,
  maxSpans,
  demo = false,
  enableStudio = true,
  studioHome = false,
  studioHistory,
  desktop,
}) {
  const origins = new Set(
    allowOrigins.map((value) => {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || value !== url.origin)
        throw new Error('Allowed origins must be exact HTTP(S) origins.');
      return url.origin;
    }),
  );
  const store = new Store({ root, db, maxTraces, maxSpans });
  const reader = new AnalysisReader(store, db);
  let demoApp, origin, allowedHosts, studioPromise;
  const projects = () =>
    (studioPromise ??= import('./studio/http.js').then((m) =>
      m.studioRoutes(origin, { historyDir: studioHistory, desktop }),
    ));
  const server = createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    let ingest = false;
    try {
      if (!allowedHosts?.has(req.headers.host)) throw new InputError('Unrecognized request host.', 403);
      const url = new URL(req.url, origin);
      if (desktop && req.headers['x-tracecode-desktop'] !== desktop.key)
        throw new InputError('Use this workspace from its TraceCode desktop window.', 403);
      if (enableStudio && url.pathname === '/studio' && req.headers.host !== new URL(origin).host) {
        res.writeHead(302, { location: origin + '/studio' });
        return res.end();
      }
      if (url.pathname === '/studio' || url.pathname.startsWith('/studio/')) {
        if (!enableStudio)
          throw new InputError('Project Studio is available from the main launcher.', 404);
        res.setHeader('cross-origin-embedder-policy', 'require-corp');
        res.setHeader('cross-origin-opener-policy', 'same-origin');
        res.setHeader(
          'content-security-policy',
          "default-src 'self'; script-src 'self'; style-src 'self'" +
            (desktop ? " 'unsafe-inline'" : '') +
            "; img-src 'self' data: blob:" +
            (desktop ? " https:; media-src 'self' blob: https:" : '') +
            "; font-src 'self'; connect-src 'self'; frame-src http://*.localhost:*; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        );
      }
      if (
        enableStudio &&
        url.pathname.startsWith('/studio-api/') &&
        (await (await projects()).handle(req, res, url))
      )
        return;
      if (studioHome && url.pathname === '/' && req.method === 'GET') {
        res.writeHead(302, { location: '/studio' });
        return res.end();
      }
      ingest = url.pathname === '/v1/traces';
      const caller = req.headers.origin;
      if (caller && caller !== 'http://' + req.headers.host) {
        if (!ingest || !origins.has(caller)) throw new InputError('Origin is not permitted.', 403);
        res.setHeader('access-control-allow-origin', caller);
        res.setHeader('vary', 'Origin');
      }
      if (ingest && req.method === 'OPTIONS') {
        res.setHeader('access-control-allow-methods', 'POST');
        res.setHeader('access-control-allow-headers', 'content-type, content-encoding');
        res.writeHead(204);
        return res.end();
      }
      if (ingest) {
        if (req.method !== 'POST') throw new InputError('Use POST.', 405);
        const type = mediaType(req.headers['content-type']),
          encoding = req.headers['content-encoding']?.trim().toLowerCase() ?? 'identity';
        const receipt = store.ingest(decodeTraceBody(await body(req), type, encoding));
        const reply = traceReply(type, 200, receipt);
        return send(res, reply.status, reply.type, reply.bytes);
      }
      if (demoApp && url.pathname.startsWith('/demo') && (await demoApp.handle(req, res, url))) return;
      if (req.method !== 'GET') throw new InputError('Use GET.', 405);
      if (url.pathname === '/health') return json(res, 200, { status: 'ok' });
      if (url.pathname === '/api/info')
        return json(res, 200, {
          name: 'TraceCode',
          demo,
          studio: enableStudio,
          maxTraces: store.maxTraces,
          maxSpans: store.maxSpans,
        });
      if (url.pathname.startsWith('/api/query/'))
        return json(
          res,
          200,
          await reader.run(url.pathname.slice(11), readArguments(url.searchParams)),
        );
      const vendor = desktop && desktopAssets.get(url.pathname);
      if (vendor) return send(res, 200, vendor[1], readFileSync(require.resolve(vendor[0])));
      const asset = assets.get(url.pathname);
      if (!asset) throw new InputError('Not found.', 404);
      return send(res, 200, asset[1], readFileSync(new URL('../web/' + asset[0], import.meta.url)));
    } catch (error) {
      const busy = [5, 6].includes((error.errcode ?? 0) & 255);
      const status = busy ? 503 : (error.status ?? 500);
      if (status === 503 && !res.headersSent) res.setHeader('retry-after', '1');
      const message = busy
        ? 'Archive is busy. Retry the request.'
        : status === 500
          ? 'Internal TraceCode error.'
          : error.message;
      if (status === 500) console.error(error);
      if (!res.headersSent && !res.destroyed) {
        if (ingest) {
          const reply = traceError(mediaType(req.headers['content-type']), error);
          send(res, reply.status, reply.type, reply.bytes);
        } else json(res, status, { error: message });
      }
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 12000;
  const stop = async () => {
    try {
      if (studioPromise) await (await studioPromise).studio.close();
      await demoApp?.close();
    } finally {
      try {
        if (server.listening) await new Promise((resolve) => server.close(resolve));
      } finally {
        try {
          await reader.close();
        } finally {
          store.close();
        }
      }
    }
  };
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    const actualPort = server.address().port;
    origin = 'http://127.0.0.1:' + actualPort;
    allowedHosts = new Set([
      '127.0.0.1:' + actualPort,
      'localhost:' + actualPort,
      ...(actualPort === 80 ? ['127.0.0.1', 'localhost'] : []),
    ]);
    if (demo) {
      const { createDemo } = await import('../examples/dispatch/server.js');
      demoApp = await createDemo(origin, root);
    }
    return {
      origin,
      store,
      readQuery: (name, args) => reader.run(name, args),
      readEvidence: (sites) => reader.sourceEvidence(sites),
      close: stop,
      ...(desktop && { getStudio: async () => (await projects()).studio }),
      ...(enableStudio && { openProject: async (file) => (await projects()).studio.open(file) }),
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
