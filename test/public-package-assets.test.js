import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { publicPackage } from '../lib/studio/guest/package-address.js';
import { publicPackageAssets } from '../lib/studio/public-package-assets.js';
import { packageModuleImports, packageImportMap } from '../lib/studio/package-modules.js';

const spec = '@studio-fixtures/mesh@2.4.7';
const npm = 'https://cdn.jsdelivr.net/npm/' + spec + '/dist/view.mjs';
const address = publicPackage(npm);
const cdn = 'https://cdnjs.cloudflare.com/ajax/libs/tile-kit/3.2.1/tiles.js';
const module = 'export { revision } from "./shared.mjs";';
const shared = 'export const revision="2.4.7";';
const classic = 'globalThis.tiles = 7;';
const proof = (a, s) => a + '-' + createHash(a).update(s).digest('base64');
const metadata = {
  package: '@studio-fixtures/mesh',
  version: '2.4.7',
  prefix: '/',
  files: [
    { path: '/dist/view.mjs', size: Buffer.byteLength(module), integrity: proof('sha256', module) },
    { path: '/dist/shared.mjs', size: Buffer.byteLength(shared), integrity: proof('sha256', shared) },
  ],
};
function publisher() {
  const reads = [];
  const files = new Map([
    ['https://unpkg.com/' + spec + '/?meta', JSON.stringify(metadata)],
    [
      'https://data.jsdelivr.com/v1/package/npm/' + spec + '/flat',
      JSON.stringify({ default: '/dist/view.mjs' }),
    ],
    [npm, module],
    ['https://cdn.jsdelivr.net/npm/' + spec + '/dist/shared.mjs', shared],
    [
      'https://api.cdnjs.com/libraries/tile-kit/3.2.1?fields=version,sri',
      JSON.stringify({ version: '3.2.1', sri: { 'tiles.js': proof('sha512', classic) } }),
    ],
    [cdn, classic],
  ]);
  return {
    reads,
    files,
    async fetcher(url, options) {
      if (options.method === 'HEAD') {
        assert.equal(options.redirect, 'manual');
        assert.equal(url, 'https://unpkg.com/' + spec);
        reads.push(url);
        return new Response(null, {
          status: 302,
          headers: { Location: '/' + spec + '/dist/view.mjs' },
        });
      }
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.referrerPolicy, 'no-referrer');
      assert.ok(options.signal);
      reads.push(url);
      return files.has(url) ? new Response(files.get(url)) : new Response('', { status: 404 });
    },
  };
}
async function response(resolver, route, method = 'GET') {
  const res = {
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(data) {
      this.body = data?.toString();
      return this;
    },
  };
  try {
    assert.ok(await resolver.serve({ method, headers: {} }, res, route));
  } catch (e) {
    return { status: e.status ?? 503, error: e.message };
  }
  return res;
}
async function folder(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-dependency-test-'));
  let snapshot;
  try {
    const project = path.join(root, 'project'),
      cacheDir = path.join(root, 'cache');
    await mkdir(project);
    await mkdir(cacheDir);
    await mkdir(path.join(project, 'viewer'));
    await mkdir(path.join(project, 'other'));
    await writeFile(
      path.join(project, 'viewer', 'index.html'),
      '<script type="module" src="' + npm + '"></script><script src="' + cdn + '"></script>',
    );
    await writeFile(
      path.join(project, 'other', 'other.js'),
      'const isolated="https://unpkg.com/other@9.8.7/only.js";',
    );
    snapshot = await snapshotProject(project);
    await run(snapshot, cacheDir);
  } finally {
    await snapshot?.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('public resource coordinates preserve scoped packages and directory bases across browser modules and import maps', () => {
  assert.equal(address.path, '/.tracecode/packages/npm/' + spec + '/dist/view.mjs');
  assert.equal(publicPackage(npm.replace('cdn.jsdelivr.net/npm', 'unpkg.com')).path, address.path);
  assert.ok(publicPackage(cdn));
  for (const invalid of [
    npm.replace('2.4.7', 'latest'),
    npm.replace('2.4.7', '2.x'),
    npm + '?module',
    npm.replace('https://', 'http://'),
    npm.replace('https://', 'https://user@'),
    npm.replace('/dist/', '/dist/../'),
    npm.replace('/dist/', '/%2e%2e/'),
    npm.replace('cdn.jsdelivr.net', 'mirror.invalid'),
    npm.replace('cdn.jsdelivr.net', 'cdn.jsdelivr.net.example.invalid'),
  ])
    assert.equal(publicPackage(invalid), null, invalid);
  const origin = 'http://fixture.localhost:2040';
  const js =
    'const docs="' +
    npm +
    '"; import x from "' +
    npm +
    '"; export * from "' +
    npm +
    '";const later=import("' +
    npm +
    '");';
  const result = packageModuleImports(js, origin);
  assert.equal(result.split(origin + address.path).length - 1, 3);
  assert.ok(result.includes('const docs="' + npm + '"'));
  const map = JSON.parse(
    packageImportMap(
      JSON.stringify({
        imports: { viewer: npm, 'mesh/': npm.replace('view.mjs', ''), blocked: null },
        scopes: { '/example/': { viewer: npm } },
        integrity: { [npm]: proof('sha256', module) },
      }),
      origin,
    ),
  );
  assert.equal(map.imports.viewer, origin + address.path);
  assert.equal(map.imports['mesh/'], origin + address.path.replace('view.mjs', ''));
  assert.equal(map.scopes['/example/'].viewer, map.imports.viewer);
  assert.equal(map.imports.blocked, null);
  assert.equal(map.integrity[map.imports.viewer], proof('sha256', module));
});

test('pinned packages are acquired once on demand, gated by the capture, scanned, and reusable offline after reopening', async () => {
  await folder(async (snapshot, cacheDir) => {
    const origin = publisher();
    const log = [];
    const checks = [];
    const scan = async (dir) => {
      const [file] = await readdir(dir);
      checks.push((await readFile(path.join(dir, file))).toString());
    };
    const r = publicPackageAssets({ snapshot, log: (x) => log.push(x) }, 'viewer', {
      cacheDir,
      scan,
      fetcher: origin.fetcher,
    });
    try {
      assert.equal(origin.reads.length, 0);
      assert.equal(
        (await response(r, publicPackage('https://unpkg.com/other@9.8.7/only.js').path)).status,
        404,
      );
      assert.equal((await response(r, address.path, 'POST')).status, 405);
      assert.equal(origin.reads.length, 0);
      const rows = await Promise.all(Array.from({ length: 5 }, () => response(r, address.path)));
      assert.ok(rows.every((s) => s.status === 200 && s.body === module));
      assert.equal(origin.reads.length, 2);
      assert.deepEqual(checks, [module]);
      const child = await response(r, address.path.replace('view.mjs', 'shared.mjs'));
      assert.equal(child.body, shared);
      const other = await response(r, publicPackage(cdn).path);
      assert.equal(other.body, classic);
      const count = origin.reads.length;
      assert.equal((await response(r, address.path.replace('view.mjs', 'missing.mjs'))).status, 404);
      assert.equal(origin.reads.length, count);
      assert.equal((await response(r, address.path, 'HEAD')).body, undefined);
      const defaultUrl = publicPackage(npm.replace('/dist/view.mjs', ''));
      assert.ok(defaultUrl.defaultProvider);
      const defaultAsset = await response(r, defaultUrl.path);
      assert.equal(defaultAsset.status, 307);
      assert.equal(defaultAsset.headers.location, address.path);
      const unpkgDefault = publicPackage('https://unpkg.com/' + spec);
      assert.equal((await response(r, unpkgDefault.path)).headers.location, address.path);
      assert.deepEqual(checks.sort(), [module, shared, classic].sort());
    } finally {
      await r.close();
    }
    assert.ok(!(await readdir(snapshot.parent)).some((f) => f.startsWith('browser-asset-')));
    let access = 0;
    const reopened = publicPackageAssets({ snapshot }, 'viewer', {
      cacheDir,
      fetcher: async () => {
        access++;
        throw Error('offline');
      },
      scan: async () => {
        throw Error('unexpected scan');
      },
    });
    try {
      assert.equal((await response(reopened, address.path)).body, module);
      assert.equal((await response(reopened, publicPackage(cdn).path)).body, classic);
      assert.equal(access, 0);
    } finally {
      await reopened.close();
    }
  });
});

test('a damaged local cache is checked again without returning its contents offline', async () => {
  await folder(async (snapshot, cacheDir) => {
    const registry = publisher();
    const first = publicPackageAssets({ snapshot }, 'viewer', {
      cacheDir,
      fetcher: registry.fetcher,
      scan: async () => {},
    });
    try {
      assert.equal((await response(first, address.path)).body, module);
    } finally {
      await first.close();
    }
    const db = new DatabaseSync(path.join(cacheDir, 'browser-dependencies.sqlite'));
    try {
      db.prepare('UPDATE assets SET data=? WHERE id=?').run(
        Buffer.from('different bytes'),
        address.path,
      );
    } finally {
      db.close();
    }
    let tried = 0;
    const next = publicPackageAssets({ snapshot }, 'viewer', {
      cacheDir,
      fetcher: async () => {
        tried++;
        throw Error('Offline');
      },
      scan: async () => {},
    });
    try {
      assert.equal((await response(next, address.path)).status, 503);
      assert.equal(tried, 1);
    } finally {
      await next.close();
    }
  });
});

test('computed package URLs require a captured public release or a matching public npm lock', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-public-lock-'));
  let snap, r;
  try {
    const lock = {
      lockfileVersion: 3,
      packages: {
        'node_modules/@studio-fixtures/mesh': {
          version: '2.4.7',
          integrity: proof('sha512', 'fixture archive'),
          resolved: 'https://registry.npmjs.org/@studio-fixtures/mesh/-/mesh-2.4.7.tgz',
        },
        'node_modules/internal': {
          version: '2.4.7',
          integrity: proof('sha512', 'fixture archive'),
          resolved: 'https://private.invalid/internal/-/internal-2.4.7.tgz',
        },
      },
    };
    await writeFile(path.join(root, 'package-lock.json'), JSON.stringify(lock));
    snap = await snapshotProject(root);
    const registry = publisher();
    r = publicPackageAssets({ snapshot: snap }, '', {
      fetcher: registry.fetcher,
      scan: async () => {},
    });
    assert.equal(
      (await response(r, publicPackage('https://unpkg.com/internal@2.4.7/dist/view.js').path)).status,
      404,
    );
    assert.equal(registry.reads.length, 0);
    assert.equal((await response(r, address.path)).body, module);
  } finally {
    await r?.close();
    await snap?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('publisher mismatches, failed scans and cancellation never publish a partial or unchecked asset', async () => {
  await folder(async (snapshot, cacheDir) => {
    const registry = publisher();
    let scans = 0;
    registry.files.set(npm, module.replace('revision', 'revisioN'));
    let r = publicPackageAssets({ snapshot }, 'viewer', {
      cacheDir,
      fetcher: registry.fetcher,
      scan: async () => {
        scans++;
      },
    });
    try {
      assert.match((await response(r, address.path)).error, /integrity/);
      assert.equal(scans, 0);
    } finally {
      await r.close();
    }
    registry.files.set(npm, module);
    r = publicPackageAssets({ snapshot }, 'viewer', {
      cacheDir,
      fetcher: registry.fetcher,
      scan: async () => {
        scans++;
        throw Error('Scan incomplete');
      },
    });
    try {
      assert.match((await response(r, address.path)).error, /Scan incomplete/);
      assert.equal(scans, 1);
    } finally {
      await r.close();
    }
    let began;
    const started = new Promise((resolve) => {
      began = resolve;
    });
    r = publicPackageAssets({ snapshot }, 'viewer', {
      cacheDir,
      fetcher: async (url, { signal }) => {
        began();
        await new Promise((resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
      scan: async () => {},
    });
    const pending = response(r, address.path);
    await started;
    await r.close();
    assert.equal((await pending).status, 503);
    assert.ok(!(await readdir(snapshot.parent)).some((f) => f.startsWith('browser-asset-')));
  });
});
