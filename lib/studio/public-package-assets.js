import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { publicPackage } from './guest/package-address.js';
import { scanDirectory } from './launch-scan.js';
import { serveMedia, modelTypes } from './source-media.js';

const MiB = 1024 * 1024,
  maxAsset = 8 * MiB,
  totalBudget = 48 * MiB;
const hashes = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('base64');
const media = new Map(
  Object.entries({
    js: 'text/javascript',
    mjs: 'text/javascript',
    css: 'text/css',
    wasm: 'application/wasm',
    json: 'application/json',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    woff: 'font/woff',
    woff2: 'font/woff2',
  }),
);
const mime = (file) => {
  const ext = path.posix.extname(file).toLowerCase();
  return modelTypes.get(ext) ?? media.get(ext.slice(1));
};
const publicLiteral =
  /(?:https:)?\/\/(?:unpkg\.com\/|cdn\.jsdelivr\.net\/npm\/|cdnjs\.cloudflare\.com\/ajax\/libs\/)[A-Za-z0-9@+._/-]+/gi;
const publicText =
  /\.(?:html?|[cm]?[jt]sx?|vue|svelte|astro|css|php|py|cshtml|razor|erb|jsp|ejs|twig)$/i;
const packagePrefix = '/.tracecode/packages/';
function fromRoute(pathname) {
  if (!pathname.startsWith(packagePrefix)) return null;
  const [family, ...rest] = pathname.slice(packagePrefix.length).split('/');
  const id = rest.join('/');
  let ref;
  if (family === 'npm') {
    const alias = /^(.*)\/\$entry-(unpkg|jsdelivr)\.js$/.exec(id);
    ref = alias
      ? publicPackage(
          (alias[2] === 'unpkg' ? 'https://unpkg.com/' : 'https://cdn.jsdelivr.net/npm/') + alias[1],
        )
      : publicPackage('https://cdn.jsdelivr.net/npm/' + id);
  }
  if (family === 'cdnjs') {
    const slash = id.indexOf('/'),
      coordinate = id.slice(0, slash),
      at = coordinate.lastIndexOf('@');
    if (slash < 1 || at < 1) return null;
    ref = publicPackage(
      'https://cdnjs.cloudflare.com/ajax/libs/' +
        coordinate.slice(0, at) +
        '/' +
        coordinate.slice(at + 1) +
        '/' +
        id.slice(slash + 1),
    );
  }
  return ref?.path === pathname && (ref.defaultProvider || mime(ref.file)) ? ref : null;
}
const problem = (message, status = 503) => Object.assign(new Error(message), { status });

async function limitedBody(response, limit, signal, debit) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw problem('The publisher could not supply this dependency within the preview limits.');
  }
  let size = 0;
  const parts = [];
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.length;
    debit(chunk.length);
    if (size > limit) throw problem('The browser dependency exceeds the preview size limit.');
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}
function manifest(ref, doc) {
  const result = new Map();
  function add(file, integrity, size) {
    if (
      result.size >= 20000 ||
      typeof file !== 'string' ||
      !mime(file) ||
      typeof integrity !== 'string'
    )
      return;
    const m = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(integrity);
    if (!m || Buffer.from(m[2], 'base64').length !== { sha256: 32, sha384: 48, sha512: 64 }[m[1]])
      return;
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > maxAsset)) return;
    result.set(file, { algo: m[1], digest: m[2], size });
  }
  if (ref.family === 'npm') {
    if (
      doc.package !== ref.name ||
      doc.version !== ref.version ||
      doc.prefix !== '/' ||
      !Array.isArray(doc.files)
    )
      throw problem('The publisher confirmed a different package identity.');
    for (const f of doc.files)
      if (typeof f?.path === 'string' && f.path.startsWith('/'))
        add(f.path.slice(1), f.integrity, f.size);
  } else {
    if (doc.version !== ref.version || !doc.sri || typeof doc.sri !== 'object')
      throw problem('The publisher did not confirm this release.');
    for (const [file, sri] of Object.entries(doc.sri)) add(file, sri);
  }
  return result;
}

class PackageCache {
  constructor(folder) {
    this.folder = folder;
  }
  open() {
    if (!this.folder) return null;
    if (!this.db) {
      // Studio creates this private state directory before starting a project.
      const db = new DatabaseSync(path.join(this.folder, 'browser-dependencies.sqlite'));
      try {
        db.exec(
          'PRAGMA busy_timeout=1500; PRAGMA auto_vacuum=FULL; CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, algorithm TEXT NOT NULL, digest TEXT NOT NULL, data BLOB NOT NULL, used INTEGER NOT NULL, scanned INTEGER NOT NULL)',
        );
        this.db = db;
      } catch (e) {
        db.close();
        throw e;
      }
    }
    return this.db;
  }
  get(id) {
    const db = this.open(),
      row = db
        ?.prepare('SELECT algorithm,digest,data,scanned FROM assets WHERE id=? AND length(data)<=?')
        .get(id, maxAsset);
    if (!row) return null;
    const data = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength);
    if (
      data.length > maxAsset ||
      !['sha256', 'sha384', 'sha512'].includes(row.algorithm) ||
      hashes(row.algorithm, data) !== row.digest
    ) {
      db.prepare('DELETE FROM assets WHERE id=?').run(id);
      return null;
    }
    db.prepare('UPDATE assets SET used=? WHERE id=?').run(Date.now(), id);
    return { data, algo: row.algorithm, digest: row.digest, scanned: row.scanned };
  }
  put(id, record) {
    const db = this.open();
    if (!db) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT OR REPLACE INTO assets VALUES(?,?,?,?,?,?)').run(
        id,
        record.algo,
        record.digest,
        record.data,
        Date.now(),
        record.scanned,
      );
      db.exec(
        'DELETE FROM assets WHERE id IN (SELECT id FROM (SELECT id, sum(length(data)) OVER (ORDER BY used DESC,id) AS bytes, row_number() OVER (ORDER BY used DESC,id) AS n FROM assets) WHERE bytes>50331648 OR n>192); COMMIT',
      );
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  close() {
    this.db?.close();
  }
}

// Network authority comes from the capture. The guest can only name a file
// inside a release whose public identity is evidenced in this project's source.
export function publicPackageAssets(
  session,
  scope,
  { fetcher = fetch, scan, cacheDir = session.browserCacheDir } = {},
) {
  const controller = new AbortController();
  const signal = session.signal
    ? AbortSignal.any([controller.signal, session.signal])
    : controller.signal;
  const releases = new Set(),
    seen = new Set(),
    catalogs = new Map(),
    busy = new Map(),
    ready = new Map(),
    misses = new Map(),
    notices = new Set();
  const cache = new PackageCache(cacheDir);
  let discovery,
    received = 0,
    storedBytes = 0;
  function observe(file, bytes) {
    if (seen.has(file) || !publicText.test(file) || bytes.length > 2 * MiB) return;
    seen.add(file);
    if (
      !bytes.includes('unpkg.com') &&
      !bytes.includes('cdn.jsdelivr.net') &&
      !bytes.includes('cdnjs.cloudflare.com')
    )
      return;
    for (const m of bytes.toString('utf8').matchAll(publicLiteral)) {
      const ref = publicPackage(m[0]);
      if (ref && releases.size < 256) releases.add(ref.key);
    }
  }
  function observeLock(bytes) {
    let lock;
    try {
      lock = JSON.parse(bytes.toString('utf8'));
    } catch {
      return;
    }
    function note(name, meta) {
      if (
        !meta ||
        typeof meta.version !== 'string' ||
        typeof meta.integrity !== 'string' ||
        !/^sha(?:256|384|512)-/.test(meta.integrity)
      )
        return;
      const ref = publicPackage('https://unpkg.com/' + name + '@' + meta.version + '/');
      if (
        !ref ||
        meta.resolved !==
          'https://registry.npmjs.org/' +
            name +
            '/-/' +
            path.posix.basename(name) +
            '-' +
            meta.version +
            '.tgz'
      )
        return;
      if (releases.size < 256) releases.add(ref.key);
    }
    for (const [entry, meta] of Object.entries(lock?.packages ?? {})) {
      if (entry.startsWith('node_modules/')) note(entry.slice(13), meta);
    }
    for (const [name, meta] of Object.entries(lock?.dependencies ?? {})) note(name, meta);
  }
  async function discover() {
    if (!session.snapshot?.root || !session.snapshot.files) return;
    // Generated server documents do not authorize host requests. A matching
    // declaration can instead come from captured templates or browser modules.
    let budget = 32 * MiB,
      count = 0;
    for (const [file, meta] of session.snapshot.files) {
      signal.throwIfAborted();
      const lock = path.posix.basename(file) === 'package-lock.json';
      if (
        (scope && !file.startsWith(scope + '/')) ||
        file.split('/').some((s) => s.startsWith('.')) ||
        seen.has(file) ||
        (!lock && !publicText.test(file)) ||
        meta.size > (lock ? 4 : 2) * MiB ||
        meta.size > budget
      )
        continue;
      if (++count > 2048) break;
      budget -= meta.size;
      const contents = await readFile(path.join(session.snapshot.root, file));
      if (lock) observeLock(contents);
      else observe(file, contents);
    }
  }
  let networkAttempts = 0;
  function reserveRequest() {
    signal.throwIfAborted();
    if (++networkAttempts > 256)
      throw problem('The browser dependency request limit has been reached.');
  }
  async function download(url, limit) {
    reserveRequest();
    if (received >= totalBudget)
      throw problem('The browser dependency download budget has been reached.');
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
    const response = await fetcher(url, {
      signal: deadline,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (response.redirected || (response.url && response.url !== url)) {
      await response.body?.cancel();
      throw problem('The publisher redirected a pinned asset.');
    }
    return limitedBody(response, limit, deadline, (n) => {
      received += n;
      if (received > totalBudget)
        throw problem('The browser dependency download budget has been reached.');
    });
  }
  async function catalog(ref) {
    if (!catalogs.has(ref.key)) {
      if (catalogs.size >= 32) throw problem('This preview reached its public package limit.');
      const url =
        ref.family === 'npm'
          ? 'https://unpkg.com/' + ref.name + '@' + ref.version + '/?meta'
          : 'https://api.cdnjs.com/libraries/' + ref.name + '/' + ref.version + '?fields=version,sri';
      catalogs.set(
        ref.key,
        download(url, 2 * MiB)
          .then((data) => manifest(ref, JSON.parse(data.toString('utf8'))))
          .catch((e) => {
            catalogs.delete(ref.key);
            throw e;
          }),
      );
    }
    return catalogs.get(ref.key);
  }
  async function defaultEntry(ref, index) {
    let file;
    if (ref.defaultProvider === 'jsdelivr') {
      const list = JSON.parse(
        (
          await download(
            'https://data.jsdelivr.com/v1/package/npm/' + ref.name + '@' + ref.version + '/flat',
            2 * MiB,
          )
        ).toString('utf8'),
      );
      if (typeof list.default === 'string' && list.default.startsWith('/'))
        file = list.default.slice(1);
    } else {
      const url = 'https://unpkg.com/' + ref.name + '@' + ref.version;
      reserveRequest();
      const reply = await fetcher(url, {
        method: 'HEAD',
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        redirect: 'manual',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      const location = reply.headers.get('location');
      await reply.body?.cancel();
      if ([301, 302, 303, 307, 308].includes(reply.status) && location) {
        const redirect = publicPackage(new URL(location, url).href);
        if (redirect?.key === ref.key && !redirect.defaultProvider) file = redirect.file;
      }
    }
    if (!file || !index.has(file))
      throw problem('The default entry does not identify a published file in this release.', 404);
    const target = publicPackage(
      'https://cdn.jsdelivr.net/npm/' + ref.name + '@' + ref.version + '/' + file,
    );
    if (!target || target.key !== ref.key || !mime(target.file))
      throw problem('The publisher default is unavailable.', 404);
    return Buffer.from(target.path);
  }
  async function inspect(bytes, file) {
    signal.throwIfAborted();
    const dir = await mkdtemp(path.join(session.snapshot.parent, 'browser-asset-'));
    try {
      await writeFile(path.join(dir, 'asset' + path.posix.extname(file)), bytes, {
        flag: 'wx',
        mode: 0o600,
      });
      const scanning = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
      if (scan) await scan(dir, scanning, { bytes: bytes.length });
      else if (session.scanInput) {
        // A lazy asset scan has its own receipt. The interactive project stays running.
        session.security ??= { checks: [] };
        await session.scanInput(
          {
            signal: scanning,
            security: session.security,
            phase() {},
            log: (line) => session.log?.(line),
          },
          'public browser asset',
          dir,
          bytes.length,
        );
      } else await scanDirectory(dir, scanning, { bytes: bytes.length });
      signal.throwIfAborted();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  }
  async function resolve(ref) {
    if (!releases.has(ref.key)) {
      discovery ??= discover();
      await discovery;
      if (!releases.has(ref.key))
        throw problem('This package release was not declared in the captured project.', 404);
    }
    let previous;
    try {
      previous = cache.get(ref.path);
    } catch {
      /* The current run can still verify its own bytes. */
    }
    if (
      previous &&
      (ref.defaultProvider ||
        (previous.scanned <= Date.now() && Date.now() - previous.scanned <= 7 * 24 * 60 * 60 * 1000))
    )
      return previous.data;
    if (ref.defaultProvider) {
      const data = await defaultEntry(ref, await catalog(ref));
      try {
        cache.put(ref.path, {
          data,
          algo: 'sha256',
          digest: hashes('sha256', data),
          scanned: Date.now(),
        });
      } catch {}
      return data;
    }
    let record = previous;
    if (!record) {
      const index = await catalog(ref),
        item = index.get(ref.file);
      if (!item)
        throw problem('The publisher did not list this browser asset in the requested release.', 404);
      const url =
        ref.family === 'npm'
          ? 'https://cdn.jsdelivr.net/npm/' + ref.name + '@' + ref.version + '/' + ref.file
          : 'https://cdnjs.cloudflare.com/ajax/libs/' + ref.name + '/' + ref.version + '/' + ref.file;
      const data = await download(url, item.size ?? maxAsset);
      if (
        (item.size !== undefined && data.length !== item.size) ||
        hashes(item.algo, data) !== item.digest
      )
        throw problem('The downloaded browser asset failed its publisher integrity check.');
      record = { ...item, data };
    }
    await inspect(record.data, ref.file);
    record.scanned = Date.now();
    try {
      cache.put(ref.path, record);
    } catch {
      /* A full or read-only cache does not invalidate verified bytes. */
    }
    return record.data;
  }
  let active = 0;
  const queue = [];
  async function scheduled(ref) {
    if (active >= 4) await new Promise((resolve) => queue.push(resolve));
    else active++;
    try {
      signal.throwIfAborted();
      return await resolve(ref);
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  }
  function get(ref) {
    if (ready.has(ref.path)) return ready.get(ref.path);
    if (busy.has(ref.path)) return busy.get(ref.path);
    const miss = misses.get(ref.path);
    if (miss && Date.now() - miss.time < 15000) throw miss.error;
    if (busy.size >= 96) throw problem('The preview is preparing other browser dependencies.');
    const job = scheduled(ref)
      .then((data) => {
        if (ready.size < 192 && storedBytes + data.length <= 16 * MiB) {
          ready.set(ref.path, data);
          storedBytes += data.length;
        }
        return data;
      })
      .catch((error) => {
        if (misses.size >= 128) misses.delete(misses.keys().next().value);
        misses.set(ref.path, { time: Date.now(), error });
        if (releases.has(ref.key) && !notices.has(ref.key) && !signal.aborted) {
          notices.add(ref.key);
          session.log?.(
            'Browser dependency ' +
              ref.name +
              ' ' +
              ref.version +
              ' could not be prepared. ' +
              error.message,
          );
        }
        throw error;
      })
      .finally(() => busy.delete(ref.path));
    busy.set(ref.path, job);
    return job;
  }
  return {
    observe,
    hasDeclarations: () => releases.size > 0,
    async serve(req, res, pathname, local) {
      if (!pathname.startsWith(packagePrefix)) return false;
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405, { allow: 'GET, HEAD' }).end();
        return true;
      }
      const ref = fromRoute(pathname);
      if (!ref) {
        res.writeHead(404).end();
        return true;
      }
      if (ref.defaultProvider) {
        const dest = fromRoute((await get(ref)).toString('utf8'));
        if (!dest || dest.defaultProvider || dest.key !== ref.key)
          throw problem('Invalid cached package entry.');
        res.writeHead(307, { location: dest.path }).end();
        return true;
      }
      const data = (await local?.(ref)) ?? (await get(ref));
      const type = mime(ref.file);
      if (req.headers.range && !['text/javascript', 'text/css'].includes(type)) {
        await serveMedia(
          req,
          res,
          { mime: type, bytes: data.length, hash: hashes('sha256', data) },
          (a, b) => [data.subarray(a, b + 1)],
          false,
        );
      } else
        res
          .writeHead(200, { 'content-type': type, 'content-length': data.length })
          .end(req.method === 'HEAD' ? undefined : data);
      return true;
    },
    async close() {
      controller.abort();
      await Promise.allSettled([...busy.values()]);
      cache.close();
      ready.clear();
    },
  };
}
