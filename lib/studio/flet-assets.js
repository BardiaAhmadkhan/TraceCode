import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { scanLaunchInput } from './launch-scan.js';

const engine = '18b71d647a292a980abb405ac7d16fe1f0b20434';
const files = new Map([
  ['canvaskit.js', 'e77cddc61bf65c75dd24d502eaf2f8b300987428b2a348bb33996e0d378673d9'],
  ['canvaskit.wasm', 'd2a530cf04824a3f87ea062fae308637fe273ff566e012f7ff68079c3658da41'],
  ['chromium/canvaskit.js', '3fec99215ffea8c0e9ac6110ce627b94ebf7fa3c1e086aa597dcc7e4f613afa7'],
  ['chromium/canvaskit.wasm', 'b2dc8cdad4d35fa4f2c3f93d92c36508f760bd5a64e7e3f23dd62fec0fdb9653'],
  ['Roboto.woff2', '35b02ca266b79eb4996590f15817425a1ce9ebf48f84471843233ff614656bf2'],
]);
const prefix = '/.tracecode/flet/';
export async function prepareFletAssets(s) {
  const folder = path.join(s.snapshot.parent, 'flet-renderer-' + engine);
  await mkdir(folder, { recursive: true });
  const preparation = await Promise.allSettled(
    [...files].map(async ([name, hash]) => {
      const file = path.join(folder, name.replace('/', '-'));
      if (s.snapshot.fletRenderer === folder) {
        const cached = await readFile(file).catch((e) => {
          if (e.code !== 'ENOENT') throw e;
        });
        if (cached && createHash('sha256').update(cached).digest('hex') === hash) return;
      }
      const url =
        name === 'Roboto.woff2'
          ? 'https://fonts.gstatic.com/s/roboto/v32/KFOmCnqEu92Fr1Me4GZLCzYlKw.woff2'
          : 'https://www.gstatic.com/flutter-canvaskit/' + engine + '/' + name;
      const response = await fetch(url, {
        signal: AbortSignal.any([s.signal, AbortSignal.timeout(30000)]),
        redirect: 'error',
      });
      if (!response.ok)
        throw Error('The offline Flet renderer is unavailable (HTTP ' + response.status + ').');
      const parts = [];
      let bytes = 0;
      for await (const part of response.body) {
        bytes += part.length;
        if (bytes > 8 * 1024 * 1024) throw Error('The renderer exceeded its pinned size limit.');
        parts.push(part);
      }
      const buffer = Buffer.concat(parts);
      if (createHash('sha256').update(buffer).digest('hex') !== hash)
        throw Error('The Flet renderer failed its integrity check.');
      await writeFile(file, buffer);
    }),
  );
  try {
    const error = preparation.find((r) => r.status === 'rejected');
    if (error) throw error.reason;
    await scanLaunchInput(s, 'offline Flet renderer', folder);
    s.fletAssets = folder;
    s.snapshot.fletRenderer = folder;
  } catch (e) {
    delete s.snapshot.fletRenderer;
    await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    throw e;
  }
}
export async function serveFletAsset(s, req, res, pathname) {
  if (!s.fletAssets || !['GET', 'HEAD'].includes(req.method)) return false;
  const name =
    pathname === '/assets/fonts/tracecode-roboto.woff2'
      ? 'Roboto.woff2'
      : pathname.startsWith(prefix)
        ? pathname.slice(prefix.length)
        : null;
  if (!files.has(name)) return false;
  res.setHeader(
    'content-type',
    name.endsWith('.wasm')
      ? 'application/wasm'
      : name.endsWith('.js')
        ? 'text/javascript'
        : 'font/woff2',
  );
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(path.join(s.fletAssets, name.replace('/', '-'))), res);
  return true;
}
export function localizeFletAsset(pathname, data) {
  if (pathname === '/flutter_bootstrap.js') {
    const js = data.toString('utf8');
    if (js.includes(engine))
      return Buffer.from(
        js
          .replace(
            /renderer:\s*webRenderer\b/,
            'renderer: webRenderer, canvasKitBaseUrl: "' + prefix + '"',
          )
          .replace(
            'initializeEngine({useColorEmoji:',
            'initializeEngine({canvasKitBaseUrl:"' + prefix + '",useColorEmoji:',
          ),
      );
  }
  if (pathname === '/assets/FontManifest.json') {
    const fonts = JSON.parse(data);
    if (Array.isArray(fonts) && !fonts.some((f) => f.family === 'Roboto')) {
      fonts.push({ family: 'Roboto', fonts: [{ asset: 'fonts/tracecode-roboto.woff2' }] });
      return Buffer.from(JSON.stringify(fonts));
    }
  }
  return data;
}
