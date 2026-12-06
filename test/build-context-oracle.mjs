import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { withFiles } from './compose-workspace-cases.mjs';
const [product = fileURLToPath(new URL('..', import.meta.url)), out] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(path.resolve(product, 'lib/studio', name)));
const { detectEngine, call } = await load('engine.js'),
  { command } = await load('process.js'),
  { entry } = await load('archive.js');
const { snapshotProject } = await load('snapshot.js'),
  { buildProjectImage } = await load('build-input.js');
const provider = await detectEngine({ wake: true });
const files = {
  Dockerfile: 'FROM scratch\nCOPY . /proof/\n',
  '.dockerignore': [
    'small/*.bak',
    '!small/keep[23].bak',
    '**/cache',
    'private/**',
    '!private/public/**',
    '**/draft?.txt',
    '!notes/v1/draft1.txt',
    'records/**',
    '!records/keep/**',
    '!records/final.txt',
    'Dockerfile',
    '.dockerignore',
  ].join('\n'),
};
for (const dir of ['private', 'private/public', 'notes', 'notes/v1', 'notes/v1/cache', 'small'])
  for (const f of ['one.txt', 'draft1.txt', 'draft2.txt', 'keep2.bak', 'keep4.bak', '.hidden'])
    files[dir + '/' + f] = dir + ' ' + f;
for (let i = 0; i < 256; i++) files['records/batch-' + (i % 8) + '/' + i + '.bin'] = 'x'.repeat(32768);
files['records/keep/index.dat'] = 'Retained reference';
files['records/final.txt'] = 'Retained result';
function inventory(bytes) {
  const result = new Map();
  for (let p = 0; p + 512 <= bytes.length;) {
    const h = bytes.subarray(p, p + 512);
    if (!h[0]) break;
    const name = h.toString('utf8', 0, 100).split('\0')[0],
      size = parseInt(h.toString('ascii', 124, 136), 8) || 0;
    if (name.startsWith('proof/') && [0, 48].includes(h[156]))
      result.set(
        name.slice(6),
        createHash('sha256')
          .update(bytes.subarray(p + 512, p + 512 + size))
          .digest('hex'),
      );
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return [...result].sort(([a], [b]) => a.localeCompare(b, 'en'));
}
const report = await withFiles(files, async (root) => {
  const snap = await snapshotProject(root),
    signal = new AbortController().signal;
  const label = 'org.tracecode.session=' + snap.lease.id,
    prefix = 'tcstudio-' + randomBytes(9).toString('hex');
  const args = (tag) => ['build', '--network', 'none', '--pull=false', '--label', label, '--tag', tag];
  const ref = prefix + '-reference:build',
    candidate = prefix + '-candidate:build';
  const names = [];
  try {
    await snap.lease.engine(provider);
    if (provider.key === 'tracecode-wsl') {
      async function* exactFixture() {
        for (const [name, data] of Object.entries(files)) yield* entry(name, Buffer.from(data), 0o644);
        yield Buffer.alloc(1024);
      }
      const k = provider.prefix.indexOf('--exec') + 1;
      const script =
        'set -eu; d=$(mktemp -d /tmp/tracecode-oracle.XXXXXXXX); trap \'rm -rf -- "$d"\' EXIT; tar -xf - -C "$d"; "$@" -f "$d/Dockerfile" "$d"';
      await command(
        provider.program,
        [
          ...provider.prefix.slice(0, k),
          'sh',
          '-ec',
          script,
          'tracecode-oracle',
          ...provider.prefix.slice(k),
          ...args(ref),
        ],
        { input: exactFixture(), timeout: 120000 },
      );
    } else
      await call(provider, [...args(ref), '-f', path.join(root, 'Dockerfile'), root], {
        timeout: 120000,
      });
    const stats = await buildProjectImage(
      provider,
      snap,
      { context: '', dockerfile: 'Dockerfile' },
      args(candidate),
      false,
      { signal, log: () => {} },
    );
    const outputs = [];
    for (const [i, tag] of [ref, candidate].entries()) {
      const name = prefix + '-' + i;
      names.push(name);
      await call(provider, [
        'create',
        '--network',
        'none',
        '--name',
        name,
        '--label',
        label,
        tag,
        '/unused',
      ]);
      outputs.push(
        inventory(
          await call(provider, ['export', name], { timeout: 60000, maxBytes: 24 * 1024 * 1024 }),
        ),
      );
    }
    assert.deepEqual(outputs[0], outputs[1]);
    assert.ok(outputs[0].some(([p]) => p === 'small/keep2.bak'));
    assert.ok(outputs[0].some(([p]) => p === 'records/final.txt'));
    assert.ok(
      !outputs[0].some(([p]) => p === 'small/keep4.bak' || p === 'Dockerfile' || p === '.dockerignore'),
    );
    assert.ok(stats.excludedFiles >= 256);
    assert.ok(stats.excludedBytes >= 8388608);
    return {
      reference: 'Native Docker directory build',
      filesInFixture: Object.keys(files).length,
      visibleFiles: outputs[0].length,
      payloadSHA256: createHash('sha256').update(JSON.stringify(outputs[0])).digest('hex'),
      allFileNamesAndContentsMatch: true,
      ...stats,
    };
  } finally {
    for (const name of names) await call(provider, ['rm', '-f', name]).catch(() => {});
    for (const tag of [candidate, ref]) await call(provider, ['image', 'rm', tag]).catch(() => {});
    await snap.close();
  }
});
if (provider.key === 'tracecode-wsl') {
  const os = await import('node:os');
  const cache = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-oracle-leases-'));
  const leaseModule = pathToFileURL(path.join(path.resolve(product), 'lib/studio/leases.js')).href;
  const processModule = pathToFileURL(path.join(path.resolve(product), 'lib/studio/process.js')).href;
  const bridgeModule = pathToFileURL(
    path.join(path.resolve(product), 'lib/studio/build-input.js'),
  ).href;
  const prefix = provider.prefix.slice(0, provider.prefix.indexOf('--exec') + 1);
  const env = { ...process.env, TMPDIR: cache, TEMP: cache, TMP: cache };
  let orphan;
  try {
    const prepare = [
      'const [leaseUrl,processUrl,providerJson]=process.argv.slice(1);',
      'const {allocateLease}=await import(leaseUrl),{command}=await import(processUrl),p=JSON.parse(providerJson);',
      'const lease=await allocateLease();await lease.engine(p);await lease.buildInputs(p);',
      'await command(p.program,[...p.prefix.slice(0,p.prefix.indexOf("--exec")+1),"mkdir","-m","700","/tmp/tracecode-build-"+lease.id]);',
      'console.log(lease.id);',
    ].join('\n');
    orphan = (
      await command(
        process.execPath,
        ['--input-type=module', '-e', prepare, leaseModule, processModule, JSON.stringify(provider)],
        { env, timeout: 60000 },
      )
    )
      .toString()
      .trim();
    assert.match(orphan, /^[0-9a-f-]{36}$/);
    await command(provider.program, [...prefix, 'test', '-d', '/tmp/tracecode-build-' + orphan]);
    const sweep =
      'const {recoverLeases}=await import(process.argv[1]);const r=await recoverLeases();if(r.pending)process.exitCode=1;';
    await command(process.execPath, ['--input-type=module', '-e', sweep, leaseModule], {
      env,
      timeout: 120000,
    });
    await command(provider.program, [...prefix, 'test', '!', '-e', '/tmp/tracecode-build-' + orphan]);
    report.orphanedBuildWorkspaceRecovered = true;
  } finally {
    if (orphan && /^[0-9a-f-]{36}$/.test(orphan))
      await (await import(bridgeModule)).removeBuildInputs(provider, orphan);
    await fs.rm(cache, { recursive: true, force: true });
  }
}
if (out) await fs.writeFile(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
