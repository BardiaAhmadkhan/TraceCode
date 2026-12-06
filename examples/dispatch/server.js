import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { startCarrier } from './carrier.js';
import { quoteShipment } from './shipping.js';
import { createNodeTracer } from '../../sdk/node.js';
import { tracecodeJsx } from '../../sdk/jsx.js';
import { json, send } from '../../lib/server.js';

export async function createDemo(origin, root) {
  const endpoint = origin + '/v1/traces';
  const view = new URL('./panel.tsx', import.meta.url);
  const script = ts.transpileModule(readFileSync(view, 'utf8'), {
    fileName: fileURLToPath(view),
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
    },
    transformers: { before: [tracecodeJsx({ root })] },
  }).outputText;
  const assets = new Map([
    ['/demo', ['text/html', readFileSync(new URL('./index.html', import.meta.url))]],
    ['/demo/panel.js', ['text/javascript', script]],
  ]);
  const preactDir = new URL('dist/preact.module.js', import.meta.resolve('preact/package.json'));
  assets.set('/demo/preact.js', ['text/javascript', readFileSync(preactDir)]);
  assets.set('/demo/browser.js', [
    'text/javascript',
    readFileSync(new URL('../../sdk/browser.js', import.meta.url)),
  ]);
  for (const name of ['wire.js', 'element.js', 'inspector.js'])
    assets.set('/demo/' + name, [
      'text/javascript',
      readFileSync(new URL('../../sdk/' + name, import.meta.url)),
    ]);
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE tariffs(zone TEXT PRIMARY KEY,cents INTEGER); INSERT INTO tariffs VALUES('local',850); CREATE TABLE advisories(code TEXT PRIMARY KEY,message TEXT); INSERT INTO advisories VALUES('unavailable','Carrier unavailable. Please try again.');",
  );
  let carrier;
  try {
    carrier = await startCarrier(endpoint, root);
  } catch (error) {
    db.close();
    throw error;
  }
  const tracer = createNodeTracer({
    service: 'dispatch-api',
    version: '1.0.0',
    root,
    endpoint,
    propagateTo: [carrier.origin],
  });
  return {
    async handle(req, res, url) {
      const asset = assets.get(url.pathname === '/demo/' ? '/demo' : url.pathname);
      if (asset && req.method === 'GET') {
        send(res, 200, asset[0], asset[1]);
        return true;
      }
      if (url.pathname !== '/demo/api/quote' || req.method !== 'POST') return false;
      const mode = url.searchParams.get('mode') === 'unavailable' ? 'unavailable' : 'normal';
      const result = await tracer.incoming(
        req.headers.traceparent,
        { name: 'POST /quote' },
        async (ctx) => {
          const result = await quoteShipment(tracer, db, carrier.origin, mode);
          if (result.status >= 400) ctx.fail();
          return result;
        },
      );
      json(res, result.status, { message: result.message });
      return true;
    },
    async close() {
      await carrier.close();
      await tracer.flush();
      db.close();
    },
  };
}
