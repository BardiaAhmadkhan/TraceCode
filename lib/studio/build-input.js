import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, utimes } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { capturedBlocks, entryHeader, reviewedBytes, workspaceTar } from './archive.js';
import { transformFile } from './transform.js';
import { command } from './process.js';
import {
  buildIgnore,
  buildInputs,
  unavailableBuildInput,
  unavailableBuildMessage,
} from './build-controls.js';

const posix = path.posix;
const leaseId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
async function* buildFiles(snapshot, service, input, nodeProbe, signal, stats) {
  const root = service.context ? service.context + '/' : '';
  const ignoreMeta = snapshot.files.get(input.ignore);
  const ignored =
    ignoreMeta && ignoreMeta.size <= 131072
      ? buildIgnore(
          (await reviewedBytes(path.join(snapshot.root, input.ignore), ignoreMeta)).toString('utf8'),
        )
      : () => null;
  const emptyParents = new Set();
  async function file(key, name, transform) {
    const meta = snapshot.files.get(key);
    if (!meta || name.split('/').some((s) => !s || s === '.' || s === '..') || /[\\\0]/.test(name))
      throw Error('The build input is outside the captured project.');
    const source = path.join(snapshot.root, key);
    if (meta.size > 2 * 1024 * 1024)
      return {
        name,
        size: meta.size,
        mode: meta.executable ? 0o755 : 0o644,
        blocks: capturedBlocks(source, meta, signal),
      };
    let bytes = await reviewedBytes(source, meta);
    if (transform && /\.(?:[cm]?[jt]sx?|html?)$/i.test(key))
      bytes = Buffer.from(await transformFile(bytes.toString('utf8'), key, meta.hash));
    return { name, size: bytes.length, mode: meta.executable ? 0o755 : 0o644, blocks: [bytes] };
  }
  // Keep control inputs separate when the recipe lives beside the context.
  if (input.external) {
    yield await file(service.dockerfile, input.recipe, false);
    if (input.ignore === service.dockerfile + '.dockerignore')
      yield await file(input.ignore, input.recipe + '.dockerignore', false);
  }
  for (const key of snapshot.files.keys()) {
    signal.throwIfAborted();
    if (!key.startsWith(root)) continue;
    const rel = key.slice(root.length);
    if (
      key !== service.dockerfile &&
      key !== input.ignore &&
      rel !== '.dockerignore' &&
      ignored(rel) === true
    ) {
      stats.excludedFiles++;
      stats.excludedBytes += snapshot.files.get(key).size;
      // COPY may still need an otherwise-empty directory or a later re-included child.
      const parent = posix.dirname(rel);
      if (parent !== '.' && !emptyParents.has(parent)) {
        emptyParents.add(parent);
        yield { name: 'context/' + parent, directory: true };
      }
      continue;
    }
    const item = await file(key, 'context/' + rel, nodeProbe);
    stats.stagedFiles++;
    stats.stagedBytes += item.size;
    yield item;
  }
}
async function* contextArchive(files) {
  for await (const f of files) {
    if (f.directory) {
      yield* entryHeader(f.name, 0, 0o755, '5');
      continue;
    }
    yield* entryHeader(f.name, f.size, f.mode);
    yield* f.blocks;
    yield Buffer.alloc((512 - (f.size % 512)) % 512);
  }
  yield Buffer.alloc(1024);
}
function guestRoot(id) {
  if (!leaseId.test(id)) throw Error('Invalid build workspace lease.');
  return '/tmp/tracecode-build-' + id;
}
function guestCommand(provider) {
  const split = provider.prefix.indexOf('--exec');
  if (
    provider.key !== 'tracecode-wsl' ||
    provider.program !== 'wsl.exe' ||
    split < 0 ||
    provider.prefix[split + 1] !== 'docker'
  )
    throw Error('Unknown private build client.');
  return { prefix: provider.prefix.slice(0, split + 1), docker: provider.prefix.slice(split + 1) };
}
// All shell text is part of TraceCode. Recipe text is carried as a regular file,
// and every project argument is passed as its own argv entry to the Docker client.
const checkRoot =
  'test ! -L "$root" && test "$(readlink -f "$root")" = "$root" && test "$(stat -c %u "$root")" = "$(id -u)" && test "$(stat -c %a "$root")" = 700';
export async function removeBuildInputs(provider, id) {
  if (provider.key !== 'tracecode-wsl') return;
  const root = guestRoot(id),
    { prefix } = guestCommand(provider);
  await command(
    provider.program,
    [
      ...prefix,
      'sh',
      '-ec',
      'root=$1; if test -e "$root" || test -L "$root"; then ' +
        checkRoot +
        ' || exit 72; rm -rf -- "$root"; fi',
      'tracecode-clean',
      root,
    ],
    { timeout: 15000 },
  );
}
export async function buildProjectImage(provider, snapshot, service, args, nodeProbe, session) {
  if (unavailableBuildInput(snapshot, service)) throw Error(unavailableBuildMessage);
  const input = buildInputs(snapshot.files, service);
  const options = {
    signal: session.signal,
    timeout: 600000,
    onOutput: session.log,
    maxBytes: 16 * 1024 * 1024,
  };
  if (!input.external && !input.ignore) {
    await command(provider.program, [...provider.prefix, ...args, '-f', input.relative, '-'], {
      ...options,
      input: workspaceTar(snapshot, { nodeProbe, signal: session.signal }, service.context, false),
    });
    return;
  }
  const stats = {
    mode: 'directory',
    stagedFiles: 0,
    stagedBytes: 0,
    excludedFiles: 0,
    excludedBytes: 0,
  };
  const files = buildFiles(snapshot, service, input, nodeProbe, session.signal, stats);
  if (provider.key === 'tracecode-wsl') {
    await snapshot.lease.buildInputs(provider);
    const root = guestRoot(snapshot.lease.id),
      { prefix, docker } = guestCommand(provider);
    const script = [
      'set -eu',
      'umask 077',
      'root=$1; recipe=$2; shift 2',
      'mkdir -p -- "$root"',
      checkRoot + ' || exit 72',
      'd=$(mktemp -d "$root/input.XXXXXXXX")',
      'trap \u0027rm -rf -- "$d"\u0027 EXIT',
      'trap \u0027exit 130\u0027 HUP INT TERM',
      'mkdir "$d/context"',
      'tar -xf - -C "$d"',
      '"$@" -f "$d/$recipe" "$d/context"',
    ].join('\n');
    await command(
      provider.program,
      [...prefix, 'sh', '-ec', script, 'tracecode-build', root, input.recipe, ...docker, ...args],
      { ...options, input: contextArchive(files) },
    );
    return stats;
  }
  const staging = await mkdtemp(path.join(snapshot.parent, 'build-input-'));
  try {
    const context = path.join(staging, 'context');
    await mkdir(context, { mode: 0o700 });
    for await (const f of files) {
      session.signal.throwIfAborted();
      const target = path.join(staging, ...f.name.split('/'));
      if (f.directory) {
        await mkdir(target, { recursive: true, mode: 0o755 });
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await pipeline(
        Readable.from(f.blocks, { objectMode: false }),
        createWriteStream(target, { flags: 'wx', mode: f.mode }),
        { signal: session.signal },
      );
      if (process.platform !== 'win32') await chmod(target, f.mode);
      await utimes(target, 0, 0);
    }
    await command(
      provider.program,
      [...provider.prefix, ...args, '-f', path.join(staging, input.recipe), context],
      options,
    );
    return stats;
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
}
