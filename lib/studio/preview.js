import { isUtf8 } from 'node:buffer';
import { previewRedirect } from './preview-redirect.js';
import { createPageSession } from './page-session.js';
import { pageAddress } from './page-address.js';
import {
  connectionsOf,
  publicRoutes,
  serviceRequest,
  serviceRedirect,
  serviceCookie,
  requestCookies,
} from './project-endpoints.js';
import { instrumentFletRenderer } from './flet-renderer.js';
import { serveFletAsset, localizeFletAsset } from './flet-assets.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { sourceMedia, serveMedia, modelTypes } from './source-media.js';
import { packageModuleImports } from './package-modules.js';
import { createPreviewLibraries, localizeScriptTags, scriptBootstrap } from './preview-libraries.js';
import { directoryIndexes, staticRoute } from './static-routes.js';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { primaryImageSurface } from './image-source.js';
import { annotateHtml, transformFile } from './transform.js';
import ts from 'typescript';
import { sourceModule, styleModule, styleParameter } from './browser-modules.js';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

const types = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/javascript',
  '.tsx': 'text/javascript',
  '.jsx': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pck': 'application/octet-stream',
  '.data': 'application/octet-stream',
};
export async function readBody(req, max) {
  const chunks = [];
  let count = 0;
  for await (const b of req) {
    count += b.length;
    if (count > max) throw Object.assign(new Error('Request exceeds its size limit.'), { status: 413 });
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}
async function asset(snapshot, t, indexes, libraries, pathname, search) {
  let name;
  try {
    name = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (
    name.includes('\\') ||
    name.includes('\0') ||
    name.split('/').some((p) => p === '..' || p.startsWith('.'))
  )
    return null;
  const route = staticRoute(snapshot.files, indexes, t.dir, name.replace(/^\/+/, ''));
  if (route?.redirect)
    return { status: 308, headers: { location: pathname + '/' + search }, body: Buffer.alloc(0) };
  const file = route?.file ?? (name === '/' ? (t.siteHome ?? t.entry) : null);
  if (!file) return null;
  const meta = snapshot.files.get(file),
    ext = path.extname(file).toLowerCase();
  if (!meta) return null;
  if (modelTypes.has(ext))
    return {
      media: { mime: modelTypes.get(ext), bytes: meta.size, hash: meta.hash },
      file: path.join(snapshot.root, file),
    };
  if (!types[ext]) {
    const media = sourceMedia(file, meta);
    return media ? { media, file: path.join(snapshot.root, file) } : null;
  }
  if (t.moduleSource && ext === '.css' && new URLSearchParams(search).has(styleParameter))
    return {
      status: 200,
      headers: { 'content-type': 'text/javascript' },
      body: Buffer.from(styleModule),
    };
  let bytes = await readFile(path.join(snapshot.root, file));
  libraries.observe(file, bytes);
  if (
    (t.kind !== 'build' || /\.html?$/i.test(file)) &&
    /\.(?:html?|[jt]sx?|mjs)$/i.test(file) &&
    bytes.length <= 2 * 1024 * 1024
  ) {
    let src = transformFile(bytes.toString('utf8'), file, meta.hash);
    if (/\.(?:tsx?|jsx)$/.test(file))
      src = ts.transpileModule(src, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;
    if (t.moduleSource && /\.(?:m?js|ts)$/i.test(file)) {
      const module = sourceModule(src, path.posix.relative(t.dir || '.', file), t.dir, snapshot.files);
      if (!module) throw Error('This source module requires the project build tool.');
      src = module.source;
    }
    bytes = Buffer.from(src);
  }
  return { status: 200, headers: { 'content-type': types[ext] }, body: bytes };
}
const browserScript = Buffer.concat([
  scriptBootstrap,
  ...(await Promise.all(
    ['picker.js', 'compare.js', 'browser.js', 'pages.js'].map((name) =>
      readFile(new URL('./guest/' + name, import.meta.url)),
    ),
  )),
]);
const fletScript = Buffer.concat(
  await Promise.all(
    ['flet.js', 'flet-picker.js'].map((f) => readFile(new URL('./guest/' + f, import.meta.url))),
  ),
);
function inject(bytes, routes, origin, captured, status = 200) {
  const html = localizeScriptTags(bytes.toString('utf8'), origin, captured),
    index = /<head(?:\s[^>]*|)>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const at = index ? index.index + index[0].length : 0;
  const config = routes?.length
    ? ' data-service-routes="' + encodeURIComponent(JSON.stringify(routes)) + '"'
    : '';
  return Buffer.from(
    html.slice(0, at) +
      '<script src="/.tracecode/browser.js"' +
      config +
      ([401, 403].includes(status) ? ' data-page-status="' + status + '"' : '') +
      (captured ? ' data-captured-scripts' : '') +
      '></script>' +
      html.slice(at),
  );
}
const gatewayInstance = randomBytes(16).toString('hex');
export async function startPreview(session, management, served = primaryImageSurface(session.target)) {
  const surface =
    session.browserSurface ?? (session.target.adapter === 'static' ? session.target : null);
  const homeDir = surface?.siteHome && path.posix.dirname(surface.siteHome);
  const site = homeDir ? { ...surface, dir: homeDir === '.' ? '' : homeDir } : surface;
  const indexes = site ? directoryIndexes(session.snapshot.files.keys()) : null;
  const libraries = createPreviewLibraries(session, site?.dir);
  const homeFile = site && (indexes.get(site.dir || '.') ?? site.siteHome ?? site.entry);
  const entryPath =
    site && site.entry !== homeFile
      ? '/' +
        path.posix
          .relative(site.dir || '.', site.entry)
          .split('/')
          .map(encodeURIComponent)
          .join('/')
      : null;
  let annotatedDocument;
  const host = 'p-' + randomBytes(10).toString('hex') + '.localhost';
  let origin,
    pageSession,
    retiring = false;
  const views = new Map();
  const signalClosing = (response, id) => response.write('event: retiring\ndata: ' + id + '\n\n');
  async function retire() {
    retiring = true;
    if (!views.size) return;
    const leaving = [...views.entries()];
    for (const [id, v] of leaving) if (!v.response.destroyed) signalClosing(v.response, id);
    let timer;
    try {
      await Promise.race([
        Promise.all(leaving.map(([, v]) => v.detached)),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 1200);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host === pageSession.host)
        return await pageSession.handle(req, res, new URL(req.url, pageSession.origin), readBody);
      if (req.headers.host !== new URL(origin).host) {
        res.writeHead(403);
        return res.end();
      }
      const url = new URL(req.url, origin);
      const documentRequest =
        served?.source &&
        req.method === 'GET' &&
        (url.pathname === '/' || url.pathname === '/' + served.document);
      if (documentRequest) session.verifiedPage = undefined;
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      // Navigation POSTs under no-referrer carry an opaque Origin in Chromium.
      // Same-origin preserves real form origins and suppresses external referrers.
      res.setHeader('referrer-policy', 'same-origin');
      res.setHeader('cross-origin-embedder-policy', 'require-corp');
      res.setHeader('cross-origin-resource-policy', 'cross-origin');
      res.setHeader('cross-origin-opener-policy', 'same-origin');
      res.setHeader(
        'content-security-policy',
        "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-ancestors " +
          management +
          ' ' +
          pageSession.origin +
          "; form-action 'self'; base-uri 'self'",
      );
      if (req.headers.origin && req.headers.origin !== origin) {
        res.writeHead(403);
        return res.end();
      }
      if (
        session.target.legacyFlet &&
        url.pathname === '/.tracecode/view-lifetime' &&
        req.method === 'GET'
      ) {
        if (views.size >= 24) {
          res.writeHead(204);
          return res.end();
        }
        const id = randomBytes(12).toString('hex'),
          v = { response: res };
        v.detached = new Promise((resolve) => {
          v.finish = resolve;
        });
        views.set(id, v);
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write(': connected\n\n');
        if (retiring) signalClosing(res, id);
        res.once('close', () => {
          if (!retiring) {
            views.delete(id);
            v.finish();
          }
        });
        return;
      }
      if (session.target.legacyFlet && url.pathname === '/.tracecode/closed' && req.method === 'GET') {
        const id = url.searchParams.get('view'),
          v = views.get(id);
        if (!retiring || !v) {
          res.writeHead(404);
          return res.end();
        }
        res.once('finish', () => {
          v.finish();
          views.delete(id);
        });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        return res.end(
          '<!doctype html><html lang="en"><title>Preview closed</title><body><main><h1>Preview closed</h1><p>Return to TraceCode to open the current application.</p></main></body></html>',
        );
      }
      if (url.pathname === '/.tracecode/browser.js') {
        res.setHeader('content-type', 'text/javascript');
        const prelude = Buffer.from(
          "window[Symbol.for('tracecode.preview.parent')]=s=>s===" +
            JSON.stringify(management) +
            '||s===' +
            JSON.stringify(pageSession.origin) +
            ";window[Symbol.for('tracecode.preview.page-address')]=" +
            pageAddress.toString() +
            ';\n',
        );
        return res.end(
          Buffer.concat(
            session.target.legacyFlet
              ? [prelude, fletScript, Buffer.from('\n'), browserScript]
              : [prelude, browserScript],
          ),
        );
      }
      if (url.pathname === '/.tracecode/spans') {
        if (
          req.method !== 'POST' ||
          req.headers.origin !== origin ||
          !req.headers['content-type']?.startsWith('application/json')
        ) {
          res.writeHead(403);
          return res.end();
        }
        session.telemetry(JSON.parse(await readBody(req, 256 * 1024)));
        res.writeHead(204);
        return res.end();
      }
      if (await libraries.serve(req, res, url.pathname, url.search)) return;
      if (await serveFletAsset(session, req, res, url.pathname)) return;
      const headers = {};
      for (const h of ['accept', 'content-type', 'traceparent', 'cookie', 'range', 'if-none-match'])
        if (req.headers[h]) headers[h] = req.headers[h];
      let result;
      const forward = serviceRequest(session.target, url.pathname);
      if (forward) {
        if (
          forward.denied ||
          req.headers['sec-fetch-site'] === 'cross-site' ||
          (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== origin)
        ) {
          res.writeHead(403);
          return res.end('Unknown project service route.');
        }
        if (session.startup && !(await session.startup.wait(forward.service.key, res))) {
          if (res.destroyed) return;
          res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '2' });
          return res.end(
            JSON.stringify({ error: 'The project service is still starting or the project closed.' }),
          );
        }
        if (res.destroyed) return;
        if (session.signal?.aborted) {
          res.writeHead(503);
          return res.end();
        }
      }
      const requestBody = ['GET', 'HEAD'].includes(req.method)
        ? undefined
        : await readBody(req, 4 * 1024 * 1024);
      const isolated = connectionsOf(session.target).length > 1;
      const omit = forward && req.headers['x-tracecode-omit-credentials'] === '1';
      if (headers.cookie) {
        const sameSiteProxy = forward?.service?.routes.some((r) => {
          const base = r.upstream ?? r.prefix;
          return r.relative && (!base || forward.path === base || forward.path.startsWith(base + '/'));
        });
        const value =
          !omit &&
          requestCookies(headers.cookie, forward?.service?.key, !isolated || !forward || sameSiteProxy);
        if (value) headers.cookie = value;
        else delete headers.cookie;
      }
      // Keep the project's authentication checks on the primary application as well as
      // its mapped services. These headers are forwarded only inside this run.
      for (const name of [
        'authorization',
        'x-csrf-token',
        'x-xsrf-token',
        'x-csrftoken',
        'requestverificationtoken',
        'x-requested-with',
      ])
        if (req.headers[name]) headers[name] = req.headers[name];
      if (req.headers.origin === origin) {
        const matching = forward?.service.routes.filter((r) => {
          const base = r.upstream ?? r.prefix;
          return !base || forward.path === base || forward.path.startsWith(base + '/');
        });
        // Require unambiguous same-origin route evidence. A separate service's
        // cross-origin client request cannot assert the service's own origin.
        if (!forward || (matching?.length && matching.every((r) => r.relative)))
          headers.origin = origin;
      }
      if (forward) {
        const endpoint = session.endpoints?.get(forward.service.key);
        // Older single-service sessions may already have an open private bridge.
        const bridge =
          endpoint?.bridge ??
          (!session.endpoints && connectionsOf(session.target).length === 1
            ? session.serviceRun?.runner?.bridge
            : null);
        const status = session.serviceState
          ? session.serviceState(forward.service).status
          : session.serviceRun?.status;
        if (status !== 'running' || !bridge) {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'The project service is offline.' }));
        }
        for (const name of ['if-match', 'if-unmodified-since', 'idempotency-key'])
          if (req.headers[name]) headers[name] = req.headers[name];
        result = await bridge.request(req.method, forward.path + url.search, headers, requestBody);
      } else if (site) {
        if (['GET', 'HEAD'].includes(req.method)) {
          result = await asset(session.snapshot, site, indexes, libraries, url.pathname, url.search);
          if (
            !result &&
            session.browserSurface?.kind === 'build' &&
            /text\/html/i.test(req.headers.accept ?? '') &&
            !path.posix.extname(url.pathname) &&
            !url.pathname.split('/').some((s) => s.startsWith('.') || s === 'api')
          ) {
            result = await asset(session.snapshot, site, indexes, libraries, '/', '');
          }
        }
      } else {
        const parentTrace = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/i.exec(
          headers.traceparent ?? '',
        );
        const record =
          parentTrace &&
          Number.parseInt(parentTrace[3], 16) % 2 === 1 &&
          !/^0+$/.test(parentTrace[1]) &&
          !/^0+$/.test(parentTrace[2]) &&
          !session.target.nodeProbe &&
          !['Flask', 'FastAPI', 'Django', 'Flet'].includes(session.target.framework);
        const start = BigInt(Date.now()) * 1000000n,
          clock = process.hrtime.bigint();
        try {
          result = await session.runner.bridge.request(
            req.method,
            url.pathname + url.search,
            headers,
            requestBody,
          );
        } finally {
          if (record) {
            const status = result?.status ?? 502;
            try {
              session.telemetry({
                resourceSpans: [
                  {
                    resource: {
                      attributes: [
                        { key: 'service.name', value: { stringValue: 'project.preview-gateway' } },
                        { key: 'service.instance.id', value: { stringValue: gatewayInstance } },
                      ],
                    },
                    scopeSpans: [
                      {
                        spans: [
                          {
                            traceId: parentTrace[1],
                            parentSpanId: parentTrace[2],
                            spanId: randomBytes(8).toString('hex'),
                            name: req.method + ' at sandbox boundary',
                            kind: 2,
                            startTimeUnixNano: String(start),
                            endTimeUnixNano: String(start + process.hrtime.bigint() - clock),
                            status: { code: status >= 400 ? 2 : 0 },
                            attributes: [
                              { key: 'tracecode.layer', value: { stringValue: 'http' } },
                              { key: 'http.response.status_code', value: { intValue: String(status) } },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              });
            } catch {
              /* Evidence storage must not change the application's response. */
            }
          }
        }
      }
      if (!result) {
        res.writeHead(404);
        return res.end('Asset unavailable.');
      }
      if (result.media) {
        await serveMedia(
          req,
          res,
          result.media,
          (start, end) => createReadStream(result.file, { start, end }),
          false,
        );
        return;
      }
      const ct = result.headers['content-type'] ?? 'application/octet-stream';
      res.setHeader('content-type', ct);
      if (
        req.method === 'GET' &&
        result.status === 200 &&
        result.body.length <= 2 * 1024 * 1024 &&
        /text\/css/i.test(ct)
      ) {
        const digest = createHash('sha256').update(result.body).digest('hex');
        session.styleFiles ??= new Map();
        if (!session.styleFiles.has(url.pathname) && session.styleFiles.size < 1000) {
          const matches = [...session.snapshot.files]
            .filter(([f, m]) => f.endsWith('.css') && m.hash === digest)
            .map(([f]) => f);
          if (matches.length === 1) session.styleFiles.set(url.pathname, matches[0]);
        }
      }
      if (result.headers['set-cookie'] && !omit) {
        const cookies = result.headers['set-cookie']
          .map((c) =>
            forward ? serviceCookie(c, forward, isolated) : c.replace(/;\s*Domain=[^;]*/gi, ''),
          )
          .filter(Boolean);
        if (cookies.length) {
          res.setHeader('set-cookie', cookies);
          if (
            cookies.some(
              (c) =>
                !/(?:^|;)\s*SameSite\s*=\s*None\s*(?:;|$)/i.test(c) &&
                !/(?:^|;)\s*Max-Age\s*=\s*0\s*(?:;|$)/i.test(c),
            )
          )
            session.usesSiteSession = true;
        }
      }
      if (
        result.status === 401 &&
        typeof result.headers['www-authenticate'] === 'string' &&
        /^(?:Basic|Bearer)\s/i.test(result.headers['www-authenticate']) &&
        !/(?:^|,)\s*(?:NTLM|Negotiate)\b/i.test(result.headers['www-authenticate'])
      )
        res.setHeader('www-authenticate', result.headers['www-authenticate']);
      if (result.headers.location) {
        let redirected = false;
        if (forward) {
          const location = serviceRedirect(result.headers.location, forward, url.search);
          if (location) {
            res.setHeader('location', location);
            redirected = true;
          }
        } else {
          const location = previewRedirect(result.headers.location, url, session);
          if (location) {
            res.setHeader('location', location);
            redirected = true;
          }
        }
        if (
          !redirected &&
          result.status >= 300 &&
          result.status < 400 &&
          (req.headers['sec-fetch-mode'] === 'navigate' || req.headers['sec-fetch-dest'] === 'iframe')
        ) {
          res.writeHead(424, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(
            inject(
              Buffer.from(
                '<!doctype html><html lang="en"><title>External service needed</title><main><h1>This step uses an external service</h1><p>The sandbox can use services connected to this project. For an external sign-in, email link or invitation, use the project’s development provider or test setup. Your app still controls access.</p><p><a href="/">Return to the application</a></p></main></html>',
              ),
              [],
              origin,
              false,
            ),
          );
        }
      }
      if (result.headers['content-range'])
        res.setHeader('content-range', result.headers['content-range']);
      let data = result.body;
      if (
        [401, 403].includes(result.status) &&
        !ct.includes('text/html') &&
        req.method !== 'HEAD' &&
        req.headers['sec-fetch-mode'] === 'navigate'
      ) {
        const heading =
          result.status === 401 ? 'This page needs a sign-in' : 'The application declined this request';
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.writeHead(result.status);
        return res.end(
          inject(
            Buffer.from(
              '<!doctype html><html lang="en"><title>' +
                heading +
                '</title><main><h1>' +
                heading +
                '</h1><p>Use the account and steps supplied by this project. You can also open Pages to find another destination or its source.</p><a href="/">Return to the application</a></main></html>',
            ),
            [],
            origin,
            false,
            result.status,
          ),
        );
      }
      const encoding = result.headers['content-encoding'];
      const fletAsset =
        session.fletAssets &&
        ['/flutter_bootstrap.js', '/assets/FontManifest.json'].includes(url.pathname);
      if (
        req.method === 'GET' &&
        result.status === 200 &&
        session.target.legacyFlet &&
        url.pathname === '/main.dart.js' &&
        data.length <= 16 * 1024 * 1024
      ) {
        if (encoding && encoding !== 'identity') {
          const decode = { br: brotliDecompressSync, gzip: gunzipSync, deflate: inflateSync }[encoding];
          if (decode) data = decode(data, { maxOutputLength: 16 * 1024 * 1024 });
          else {
            res.setHeader('content-encoding', encoding);
            res.writeHead(result.status);
            return res.end(data);
          }
        }
        data = instrumentFletRenderer(data);
      } else if (
        req.method !== 'HEAD' &&
        (ct.includes('text/html') || fletAsset) &&
        data.length <= 4 * 1024 * 1024
      ) {
        if (encoding && encoding !== 'identity') {
          const decode = { br: brotliDecompressSync, gzip: gunzipSync, deflate: inflateSync }[encoding];
          if (!decode) throw new Error('Unsupported HTML encoding.');
          data = decode(data, { maxOutputLength: 8 * 1024 * 1024 });
        }
        if (documentRequest && !forward && result.status === 200) {
          const meta = session.snapshot.files.get(served.source);
          if (
            meta &&
            meta.size <= 2 * 1024 * 1024 &&
            data.length === meta.size &&
            isUtf8(data) &&
            !data.includes(0) &&
            createHash('sha256').update(data).digest('hex') === meta.hash
          ) {
            session.verifiedPage = { file: served.source, hash: meta.hash };
            data =
              annotatedDocument ??
              Buffer.from(annotateHtml(data.toString('utf8'), served.source, meta.hash));
            if (data.length <= 256 * 1024) annotatedDocument = data;
          }
        }
        data = fletAsset
          ? localizeFletAsset(url.pathname, data)
          : inject(data, publicRoutes(session.target), origin, libraries.captured, result.status);
      } else if (
        req.method === 'GET' &&
        result.status === 200 &&
        !forward &&
        /(?:java|ecma)script/i.test(ct) &&
        data.length <= 2 * 1024 * 1024
      ) {
        const decode = { br: brotliDecompressSync, gzip: gunzipSync, deflate: inflateSync }[encoding];
        let raw = !encoding || encoding === 'identity' ? data : null;
        if (decode && (await libraries.moduleCandidate(url.pathname)))
          try {
            raw = decode(data, { maxOutputLength: 4 * 1024 * 1024 });
          } catch {
            /* Preserve an upstream response when inspection is unavailable. */
          }
        let changed = false;
        if (
          raw &&
          ['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com'].some((host) =>
            raw.includes(host),
          ) &&
          isUtf8(raw)
        ) {
          const original = raw.toString('utf8'),
            local = packageModuleImports(original, origin);
          if (local !== original) {
            data = Buffer.from(local);
            changed = true;
          }
        }
        if (!changed && encoding) res.setHeader('content-encoding', encoding);
      } else if (encoding) res.setHeader('content-encoding', encoding);
      res.writeHead(result.status);
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (e) {
      if (!res.headersSent) res.writeHead(e.status ?? 502, { 'content-type': 'text/plain' });
      res.end(e.message);
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.on('upgrade', (req, socket, head) => {
    if (
      req.headers.host !== new URL(origin).host ||
      req.headers.origin !== origin ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !session.runner?.bridge
    )
      return socket.destroy();
    if (req.headers.cookie) req.headers.cookie = requestCookies(req.headers.cookie);
    session.runner.bridge.upgrade(req, socket, head);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://' + host + ':' + server.address().port;
  pageSession = createPageSession(origin, management, session.readPageCatalog, session.readPageGuide);
  return {
    origin,
    pageSession,
    entryUrl: entryPath ? origin + entryPath : undefined,
    retire,
    async close() {
      pageSession.close();
      server.closeAllConnections();
      await Promise.all([libraries.close(), new Promise((resolve) => server.close(resolve))]);
    },
  };
}
