import { stageStartup } from '../reasoning/portable-start.js';
import { open, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { transformFile } from './transform.js';

function header(name, size, mode, type = '0', link = '') {
  const b = Buffer.alloc(512);
  for (const [i, v] of [
    [0, name],
    [100, mode.toString(8).padStart(7, '0')],
    [108, '0000000'],
    [116, '0000000'],
    [124, size.toString(8).padStart(11, '0')],
    [136, '00000000000'],
    [148, '        '],
    [156, type],
    [157, link],
    [257, 'ustar'],
    [263, '00'],
  ])
    b.write(v, i);
  b.write(
    b
      .reduce((n, c) => n + c, 0)
      .toString(8)
      .padStart(6, '0') + '\0 ',
    148,
  );
  return b;
}
export function* entryHeader(name, size, mode, type = '0', link = '') {
  if (Buffer.byteLength(name) > 95 || /[^\x20-\x7e]/.test(name)) {
    const attr = ' path=' + name + '\n';
    let len = Buffer.byteLength(attr) + 1;
    while (len !== Buffer.byteLength(String(len) + attr)) len = Buffer.byteLength(String(len) + attr);
    const body = Buffer.from(len + attr);
    yield header('PaxHeader', body.length, 0o600, 'x');
    yield body;
    yield Buffer.alloc((512 - (body.length % 512)) % 512);
    name = 'PaxFile';
  }
  yield header(name, size, mode, type, link);
}
export function* entry(name, data, mode) {
  yield* entryHeader(name, data.length, mode);
  yield data;
  yield Buffer.alloc((512 - (data.length % 512)) % 512);
}
export async function* capturedBlocks(source, meta, signal, leading) {
  if (path.relative(source, await realpath(source))) throw Error('Captured file path changed.');
  const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size !== meta.size)
      throw Error('Captured file changed before staging.');
    if (leading) yield* leading;
    const hash = createHash('sha256');
    let size = 0;
    while (size < meta.size) {
      signal?.throwIfAborted();
      const block = Buffer.allocUnsafe(Math.min(256 * 1024, meta.size - size));
      const { bytesRead } = await handle.read(block, 0, block.length, size);
      if (!bytesRead) break;
      const part = block.subarray(0, bytesRead);
      size += bytesRead;
      hash.update(part);
      yield part;
    }
    if (size !== meta.size || hash.digest('hex') !== meta.hash)
      throw Error('The project copy no longer matches the reviewed files. Prepare the command again.');
  } finally {
    await handle.close();
  }
}
async function* largeEntry(source, name, meta, mode, signal) {
  yield* capturedBlocks(source, meta, signal, entryHeader(name, meta.size, mode));
  yield Buffer.alloc((512 - (meta.size % 512)) % 512);
}
export async function reviewedBytes(name, meta) {
  const mismatch = () =>
    Error('The project copy no longer matches the reviewed files. Prepare the command again.');
  if (path.relative(name, await realpath(name)) !== '') throw mismatch();
  const handle = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== meta.size || info.nlink !== 1) throw mismatch();
    const data = Buffer.alloc(meta.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) throw mismatch();
      offset += bytesRead;
    }
    if (createHash('sha256').update(data).digest('hex') !== meta.hash) throw mismatch();
    return data;
  } finally {
    await handle.close();
  }
}
export function* projectLink(name, link) {
  yield* entryHeader(name, 0, 0o777, '2', link);
}
export async function* projectionTar(snapshot, mount, signal) {
  let count = 0;
  const prefix = mount.source ? mount.source + '/' : '';
  for (const [name, meta] of snapshot.files) {
    if (mount.projection === 'file' ? name !== mount.source : !name.startsWith(prefix)) continue;
    const member = mount.projection === 'file' ? 'content' : name.slice(prefix.length);
    if (!member || member.split('/').some((s) => s === '.' || s === '..' || !s))
      throw Error('Invalid captured projection path.');
    signal?.throwIfAborted();
    yield* largeEntry(
      path.join(snapshot.root, name),
      member,
      meta,
      meta.executable ? 0o755 : 0o644,
      signal,
    );
    count++;
  }
  if (!count) throw Error('The requested project mount is empty or unavailable in the capture.');
  yield Buffer.alloc(1024);
}
export async function* workspaceTar(snapshot, target, context = '', extras = true) {
  const pack = snapshot.commandInputs;
  if (pack && (!target.verifyContents || extras || context))
    throw Error('Use this capture only for its verified command.');
  const packed = pack?.reader(target.signal);
  const startup = extras && !context && !target.manifestsOnly && target.portableScripts?.length;
  for (const [file, meta] of snapshot.files) {
    if (context && !file.startsWith(context + '/')) continue;
    if (
      target.manifestsOnly &&
      target.installManifests &&
      !target.installManifests.has(file) &&
      !/\.(?:tgz|patch)$/i.test(file)
    )
      continue;
    if (
      target.manifestsOnly &&
      !/(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml|yarn\.lock)$|\.(?:tgz|patch)$/i.test(
        file,
      )
    )
      continue;
    const name = path.join(snapshot.root, file);
    const archiveName = context ? file.slice(context.length + 1) : file,
      mode = meta.executable ? 0o755 : 0o644;
    if (
      meta.size > 2 * 1024 * 1024 &&
      !(target.manifestsOnly && path.posix.basename(file) === 'package.json')
    ) {
      yield* largeEntry(name, archiveName, meta, mode, target.signal);
      continue;
    }
    let contents = pack?.has(file)
      ? await packed(file, meta)
      : target.verifyContents
        ? await reviewedBytes(name, meta)
        : await readFile(name);
    if (target.manifestsOnly && path.posix.basename(file) === 'package.json') {
      try {
        const manifest = JSON.parse(contents.toString('utf8'));
        if (manifest && typeof manifest === 'object') {
          delete manifest.scripts;
          contents = Buffer.from(JSON.stringify(manifest));
        }
      } catch {
        /* The owning package manager diagnoses invalid manifests it actually loads. */
      }
    }
    if (startup && path.posix.basename(file) === 'package.json')
      contents = stageStartup(file, contents, target.portableScripts);
    if (target.nodeProbe && meta.size <= 2 * 1024 * 1024 && /\.(?:[cm]?[jt]sx?|html?)$/i.test(file))
      contents = Buffer.from(await transformFile(contents.toString('utf8'), file, meta.hash));
    yield* entry(archiveName, contents, mode);
  }
  if (startup) {
    yield* entry(
      '.tracecode/portable-launch.cjs',
      await readFile(new URL('./guest/portable-launch.cjs', import.meta.url)),
      0o444,
    );
    for (const { id, ...record } of target.portableScripts) {
      const bytes = Buffer.from(JSON.stringify(record));
      if (createHash('sha256').update(bytes).digest('hex') !== id)
        throw Error('The startup plan changed before staging.');
      yield* entry('.tracecode/launch-' + id + '.json', bytes, 0o444);
    }
  }
  if (extras && !target.manifestsOnly && target.nodeProbe)
    for (const name of ['probe.cjs', 'sqlite.cjs'])
      yield* entry(
        '.tracecode/' + name,
        await readFile(new URL('./guest/' + name, import.meta.url)),
        0o444,
      );
  if (
    extras &&
    !target.manifestsOnly &&
    (target.legacyFlet || ['Flask', 'FastAPI', 'Django'].includes(target.framework))
  )
    yield* entry(
      '.tracecode/python/sitecustomize.py',
      await readFile(new URL('./guest/python-probe.py', import.meta.url)),
      0o444,
    );
  if (extras && !target.manifestsOnly && target.legacyFlet)
    yield* entry(
      '.tracecode/python/tracecode_flet.py',
      await readFile(new URL('./guest/flet-probe.py', import.meta.url)),
      0o444,
    );
  if (extras && !target.manifestsOnly && target.adapter === 'duckdb')
    yield* entry(
      '.tracecode/duckdb-service.py',
      await readFile(new URL('./guest/duckdb-service.py', import.meta.url)),
      0o444,
    );
  pack?.check();
  yield Buffer.alloc(1024);
}
