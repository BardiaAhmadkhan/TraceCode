import { mkdir, readFile, readdir, realpath, lstat, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import { knownEngine } from './engine-providers.js';
import path from 'node:path';
const baseName =
  'tracecode-sessions-' + createHash('sha256').update(os.homedir()).digest('hex').slice(0, 12);
const base = path.join(os.tmpdir(), baseName);
const token = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const instance = randomUUID();
export const ownerLabel = (id) => 'org.tracecode.session=' + id;
const inflight = new Map();
let recovery, retry;
const present = async (file) => {
  try {
    return await lstat(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
};
async function parent(create = false) {
  if (create) await mkdir(base, { recursive: true, mode: 0o700 });
  const info = await present(base);
  if (!info) return;
  const expected = path.join(await realpath(os.tmpdir()), baseName);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(expected, await realpath(base)))
    throw Error('The sandbox storage directory changed.');
  return expected;
}
async function checked(id, canonical) {
  if (!token.test(id) || !canonical) return;
  const dir = path.join(canonical, id),
    info = await present(dir);
  if (!info || !info.isDirectory() || info.isSymbolicLink() || path.relative(dir, await realpath(dir)))
    return;
  const file = path.join(dir, 'owner.json'),
    record = await present(file);
  if (!record?.isFile() || record.size > 1024) return;
  const meta = JSON.parse(await readFile(file, 'utf8'));
  if (
    meta.id !== id ||
    ![1, 2].includes(meta.version) ||
    !Number.isSafeInteger(meta.pid) ||
    meta.pid < 1 ||
    (meta.version === 2 && !token.test(meta.owner))
  )
    return;
  return { dir, id, meta };
}
export async function allocateLease() {
  const root = await parent(true),
    id = randomUUID(),
    dir = path.join(root, id);
  await mkdir(dir, { mode: 0o700 });
  try {
    await writeFile(
      path.join(dir, 'owner.json'),
      JSON.stringify({ version: 2, id, pid: process.pid, owner: instance }),
      { mode: 0o600, flag: 'wx' },
    );
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
  const providers = new Map();
  return {
    id,
    dir,
    async engine(p) {
      if (!knownEngine(p?.key)) throw Error('Unknown local sandbox engine.');
      await writeFile(path.join(dir, 'engine-' + p.key), '', { mode: 0o600 });
      providers.set(p.key, p);
    },
    async buildInputs(p) {
      if (p.key !== 'tracecode-wsl' || !providers.has(p.key)) throw Error('Unknown build client.');
      await writeFile(path.join(dir, 'build-input-tracecode-wsl'), '', { mode: 0o600 });
    },
    async release() {
      const record = await checked(id, await parent());
      if (!record) return;
      if (record.meta.owner !== instance || record.meta.pid !== process.pid)
        throw Error('The sandbox owner changed.');
      await writeFile(path.join(dir, 'released'), '', { mode: 0o600 });
      const result = await sweep(record, providers);
      if (result.pending) retryLater();
      return result;
    },
  };
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}
function lines(bytes) {
  return bytes.toString().trim().split(/\r?\n/).filter(Boolean);
}
export async function removeGuestResources(provider, id) {
  if (!token.test(id)) throw Error('Invalid sandbox ownership token.');
  const { call } = await import('./engine.js'),
    marker = 'label=' + ownerLabel(id);
  const groups = [
    {
      list: ['ps', '-aq', '--filter', marker],
      remove: ['rm', '-f', '-v'],
      owns: (n) => /^[0-9a-f]{12,64}$/.test(n),
    },
    {
      list: ['network', 'ls', '--filter', marker, '--format', '{{.Name}}'],
      remove: ['network', 'rm'],
      owns: (n) => /^tcstudio-[a-f0-9]+-net(?:-(?:[1-9]|1[01]))?$/.test(n),
    },
    {
      list: ['volume', 'ls', '--filter', marker, '--format', '{{.Name}}'],
      remove: ['volume', 'rm'],
      owns: (n) => /^tcstudio-[a-f0-9]+-vol-\d+$/.test(n),
    },
    {
      list: [
        'image',
        'ls',
        '--no-trunc',
        '--filter',
        marker,
        '--format',
        '{{.Repository}}:{{.Tag}} {{.ID}}',
      ],
      remove: ['image', 'rm'],
      owns: (n) =>
        /^tcstudio-[a-f0-9]+-[a-z0-9_.-]+:(?:build|inspect|configured)$/.test(n) ||
        /^sha256:[a-f0-9]{64}$/.test(n),
      images: true,
    },
  ];
  async function owned(group) {
    const rows = lines(await call(provider, group.list, { timeout: 12000 }));
    const ids = group.images
      ? rows.flatMap((r) => {
          const [tag, id] = r.split(' ');
          if (tag === '<none>:<none>') return [id];
          return /^tcstudio-/.test(tag) ? [tag] : [];
        })
      : rows;
    if (ids.some((n) => !group.owns(n))) throw Error('Unexpected sandbox resource identifier.');
    return [...new Set(ids)];
  }
  async function clearGroup(group) {
    const ids = await owned(group);
    if (!ids.length) return;
    for (const name of ids) {
      try {
        await call(provider, [...group.remove, name], { timeout: 15000 });
      } catch {
        /* A concurrent recovery can already have removed this resource. Verify the label below. */
      }
    }
    if ((await owned(group)).length)
      throw Error('The engine still has resources belonging to the closed sandbox.');
  }
  await clearGroup(groups[0]); // Containers hold references to volumes, networks and build images.
  const results = await Promise.allSettled(groups.slice(1).map(clearGroup));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}
async function releaseEngine(record, name, providers) {
  const { detectEngine, localEngines } = await import('./engine.js');
  if (name === 'build-input-tracecode-wsl') {
    const { removeBuildInputs } = await import('./build-input.js');
    const p = providers.get('tracecode-wsl') ?? (await detectEngine({ only: 'tracecode-wsl' }));
    await removeBuildInputs(p, record.id);
  } else if (name === 'engine') {
    // Old manifests recorded no endpoint. Sweep every reachable local engine for this UUID.
    const candidates = await Promise.all(
      localEngines().map((p) => detectEngine({ only: p.key }).catch(() => null)),
    );
    const reachable = candidates.filter(Boolean);
    if (!reachable.length) throw Error('The local sandbox engine is offline.');
    await Promise.all(reachable.map((p) => removeGuestResources(p, record.id)));
  } else {
    const key = name.slice(7);
    if (!knownEngine(key)) throw Error('Unrecognized sandbox engine receipt.');
    const p = providers.get(key) ?? (await detectEngine({ only: key }));
    await removeGuestResources(p, record.id);
  }
  await rm(path.join(record.dir, name), { force: true });
}
function sweep(record, providers = new Map()) {
  const existing = inflight.get(record.id);
  if (existing) return existing;
  const work = (async () => {
    let names;
    try {
      names = await readdir(record.dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { pending: false };
      throw e;
    }
    const markers = names.filter(
      (n) => n === 'engine' || n.startsWith('engine-') || n === 'build-input-tracecode-wsl',
    );
    const payload = names.filter((n) => !markers.includes(n) && n !== 'owner.json' && n !== 'released');
    // Release private source and build copies even while the engine is offline. Leave only
    // the ownership receipt needed to finish the failed stage on a future attempt.
    const work = [
      ...payload.map((n) =>
        rm(path.join(record.dir, n), { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }),
      ),
      ...markers.map((n) => releaseEngine(record, n, providers)),
    ];
    const results = await Promise.allSettled(work);
    if (results.some((r) => r.status === 'rejected')) return { pending: true };
    await rm(record.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
    return { pending: false };
  })().finally(() => inflight.delete(record.id));
  inflight.set(record.id, work);
  return work;
}
export async function recoverLeases() {
  const root = await parent();
  let pending = false;
  if (!root) return { pending };
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !token.test(entry.name)) continue;
    try {
      const record = await checked(entry.name, root);
      if (!record) continue;
      const released = (await present(path.join(record.dir, 'released')))?.isFile();
      if (!released && alive(record.meta.pid)) continue;
      if (!released) await writeFile(path.join(record.dir, 'released'), '', { mode: 0o600 });
      if ((await sweep(record)).pending) pending = true;
    } catch (e) {
      if (e.code !== 'ENOENT') pending = true;
    }
  }
  return { pending };
}
function retryLater() {
  if (!retry) {
    retry = setTimeout(() => {
      retry = null;
      void scheduleRecovery();
    }, 60000);
    retry.unref();
  }
}
export function scheduleRecovery() {
  return (recovery ??= recoverLeases()
    .then(
      (r) => {
        if (r.pending) retryLater();
        return r;
      },
      () => {
        retryLater();
        return { pending: true };
      },
    )
    .finally(() => {
      recovery = null;
    }));
}
