import { buildRuleId } from './build-controls.js';
import { privateListName, projectPrivacy } from '../security/private-paths.js';
import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { snapshotDatabase } from './sqlite-snapshot.js';
import { InputError } from '../otlp.js';
import { allocateLease } from './leases.js';
import { ignoredProjectDirectories } from './repository-scope.js';
import { CommandInputs } from './command-inputs.js';

// File identity can corroborate a move within a filesystem. Older captures or
// filesystems without a meaningful birth time fall back to content evidence.
export const fileObjectId = (s) =>
  s.nlink === 1n && s.ino > 0n && s.birthtimeNs > 0n ? [s.dev, s.ino, s.birthtimeNs].join('|') : null;
export const fileStamp = (s) =>
  [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join('|');

// Coarse timestamps cannot distinguish equal-length rewrites within a clock tick.
// Such files are read again even when the platform advertises an inode.
const reusableIdentity = (s) => fileObjectId(s) && s.ctimeNs > 0n && s.ctimeNs % 1000000n !== 0n;
// The materialized project and the bytes eligible for security review or retrieval
// have separate ceilings. Lower capture quotas apply to both kinds of capture.
export const inspectionLimits = {
  files: 12000,
  bytes: 256 * 1024 * 1024,
  fileBytes: 64 * 1024 * 1024,
  depth: 36,
};
export const limits = {
  ...inspectionLimits,
  files: 32000,
  bytes: 1536 * 1024 * 1024,
  fileBytes: 128 * 1024 * 1024,
};
const streamThreshold = 2 * 1024 * 1024;
let zeroPage;

async function copyAndHash(handle, out, size, signal) {
  const dest = await open(out, 'wx', 0o600);
  let decoder = new TextDecoder('utf-8', { fatal: true });
  const chunk = Buffer.allocUnsafe(256 * 1024),
    digest = createHash('sha256');
  let endOfWrittenData = 0;
  try {
    for (let at = 0; at < size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - at), at);
      if (!bytesRead) throw new InputError('The project changed while opening. Open the folder again.');
      const part = chunk.subarray(0, bytesRead);
      digest.update(part);
      if (decoder) {
        if (part.includes(0)) decoder = null;
        else
          try {
            decoder.decode(part, { stream: true });
          } catch {
            decoder = null;
          }
      }
      // The destination is a newly created private file. Unwritten extents
      // read as zeros. Read and hash every source byte, including holes.
      if (
        part[0] !== 0 ||
        part[part.length - 1] !== 0 ||
        !part.equals((zeroPage ??= Buffer.alloc(chunk.length)).subarray(0, part.length))
      ) {
        // On Windows an ordinary file may need to initialize a gap before a
        // positional write can finish. Coalesce interior zeros in file order.
        // Leave a trailing run to truncate, and keep native holes on POSIX.
        if (process.platform === 'win32' && endOfWrittenData < at) {
          while (endOfWrittenData < at) {
            signal?.throwIfAborted();
            const length = Math.min(at - endOfWrittenData, 16 * zeroPage.length);
            const spans = [];
            for (let pos = 0; pos < length; pos += zeroPage.length)
              spans.push(zeroPage.subarray(0, Math.min(length - pos, zeroPage.length)));
            const { bytesWritten } = await dest.writev(spans, endOfWrittenData);
            if (!bytesWritten) throw Error('Could not finish the private project copy.');
            endOfWrittenData += bytesWritten;
          }
        }
        for (let done = 0; done < part.length;) {
          const { bytesWritten } = await dest.write(part, done, part.length - done, at + done);
          if (!bytesWritten) throw Error('Could not finish the private project copy.');
          done += bytesWritten;
        }
        endOfWrittenData = at + bytesRead;
      }
      at += bytesRead;
    }
    if (endOfWrittenData < size) await dest.truncate(size);
    if (decoder)
      try {
        decoder.decode();
      } catch {
        decoder = null;
      }
    return { hash: digest.digest('hex'), text: Boolean(decoder) };
  } finally {
    await dest.close();
  }
}
const ignored = new Set([
  '.git',
  '.hg',
  '.svn',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.docker',
  '.config',
  '.codex',
  '.tracecode',
  'node_modules',
  '.venv',
  '__pycache__',
  '.gradle',
  '.next',
  '.nuxt',
  '.godot',
  '.cache',
  '.idea',
  '.vs',
  'CMakeFiles',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.gitcredentials',
  '.git-credentials',
  '.yarnrc.yml',
  'credentials.json',
  '.credentials.json',
  'local.settings.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);
export function allowedName(name) {
  return (
    !ignored.has(name) &&
    name.toLowerCase() !== privateListName &&
    !name.startsWith('.tracecode-edit-') &&
    !/^\.env(?:$|\.)|^\.envrc$|\.(?:pem|pfx|p12|key|keystore|dpapi)$/i.test(name) &&
    !/[\x00-\x1f\x7f\\:]/.test(name) &&
    name.length <= 240
  );
}
export function within(root, value) {
  const r = path.relative(root, value);
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
}
export function generatedDirectories(entries) {
  const names = new Set(entries.map((entry) => entry.name)),
    generated = new Set();
  if (names.has('Cargo.toml') || names.has('pom.xml')) generated.add('target');
  if (entries.some((entry) => /\.(?:csproj|fsproj|vbproj)$/i.test(entry.name))) generated.add('obj');
  if (names.has('Assets') && names.has('ProjectSettings')) {
    generated.add('Library');
    generated.add('Temp');
  }
  return generated;
}
export async function resolveProjectFolder(input) {
  if (typeof input !== 'string' || !input.trim() || !path.isAbsolute(input) || input.includes('\0'))
    throw new InputError('Choose an absolute local project folder.');
  const origin = await realpath(input).catch(() => {
    throw new InputError('The selected folder is unavailable.');
  });
  const home = await realpath(os.homedir()).catch(() => path.resolve(os.homedir()));
  if (!(await lstat(origin)).isDirectory() || origin === path.parse(origin).root || origin === home)
    throw new InputError('Choose an individual project folder.');
  return origin;
}
// Keep the established contents of small checkouts, including intentionally
// gitignored fixtures. Only select the smaller Git scope after a legacy limit
// has a concrete witness. This pass reads directory entries and sizes only.
async function exceedsOriginalCapture(root, privacy, signal) {
  const pending = [['', 0]];
  let files = 0,
    bytes = 0,
    inspected = 0;
  while (pending.length) {
    signal?.throwIfAborted();
    const [rel, depth] = pending.pop(),
      folder = path.join(root, rel);
    if (depth > inspectionLimits.depth) return true;
    if (path.relative(folder, await realpath(folder)) !== '') continue;
    const entries = await readdir(folder, { withFileTypes: true }),
      generated = generatedDirectories(entries),
      names = [];
    for (const e of entries) {
      if (++inspected > inspectionLimits.files * 4) return true;
      const file = rel ? rel + '/' + e.name : e.name;
      if (!allowedName(e.name) || privacy.hides(file) || e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (
          generated.has(e.name) ||
          (e.name === 'venv' &&
            (await lstat(path.join(folder, 'venv', 'pyvenv.cfg')).catch(() => null))?.isFile())
        )
          continue;
        pending.push([file, depth + 1]);
      } else if (e.isFile() && !/-(?:wal|shm|journal)$/.test(e.name))
        names.push(path.join(folder, e.name));
    }
    for (let at = 0; at < names.length; at += 32) {
      signal?.throwIfAborted();
      for (const st of await Promise.all(
        names.slice(at, at + 32).map((f) =>
          lstat(f).catch((e) => {
            if (e.code === 'ENOENT') return null;
            throw e;
          }),
        ),
      )) {
        if (!st?.isFile()) continue;
        files++;
        bytes += st.size;
        if (
          files > inspectionLimits.files ||
          bytes > inspectionLimits.bytes ||
          st.size > inspectionLimits.fileBytes
        )
          return true;
      }
    }
  }
  return false;
}
class NeedRepositoryScope extends Error {}
export function snapshotProject(input, options = {}) {
  return captureProject(input, options);
}
async function captureProject(
  input,
  {
    signal,
    stable = false,
    textView,
    retainValidation = false,
    versionBasis,
    commandInputs = false,
  } = {},
  decided,
) {
  const origin = await resolveProjectFolder(input);
  const privacy = projectPrivacy(origin);
  const lease = await allocateLease(),
    parent = lease.dir;
  const root = path.join(parent, 'source'),
    files = new Map();
  const packed =
    commandInputs && stable && !textView && !versionBasis ? new CommandInputs(parent) : null;
  const excluded = { ignored: 0, links: 0, special: 0 };
  // A live project and its search worker share a bounded slice of already-verified input.
  // Command, version and literal-search copies never allocate this cache.
  const searchBytes = !stable && !textView ? new Map() : null;
  const storage = stable && textView?.store;
  const previous =
    storage &&
    textView.previous?.origin === origin &&
    textView.previous.privacyRevision === privacy.revision
      ? textView.previous
      : null;
  const initial =
    storage &&
    textView.capture?.origin === origin &&
    textView.capture.privacyRevision === privacy.revision
      ? textView.capture
      : null;
  const reuse = { unchangedFiles: 0, unchangedBytes: 0, sharedFiles: 0, sharedBytes: 0 };
  // A version-only snapshot may reference already committed bytes. Every other consumer
  // receives a materialized copy, including command sandboxes and restore transactions.
  const basis =
    stable &&
    !textView &&
    versionBasis?.origin === origin &&
    versionBasis.privacyRevision === privacy.revision
      ? versionBasis
      : null;
  const reusedVersionFiles = basis ? new Set() : null;
  let reusedVersionBytes = 0;
  let searchByteCount = 0;
  const watched = stable || textView ? new Map() : null;
  const statOptions = { bigint: true };
  const captureStamps = new Map();
  const buildRuleNames = new Set();
  const budget = textView
    ? {
        ...limits,
        bytes: Math.min(limits.bytes, inspectionLimits.bytes),
        fileBytes: Math.min(limits.fileBytes, inspectionLimits.fileBytes),
      }
    : limits;
  let ignoredDirs;
  let checkLegacyLimit = false;
  const sourceStamps = new Map(),
    objectIds = new Map();
  const signature = (s) => (s ? fileStamp(s) : null);
  async function current() {
    if (projectPrivacy(origin).revision !== privacy.revision) return false;
    if (ignoredDirs) {
      const latest = await ignoredProjectDirectories(origin, signal);
      if (
        !latest ||
        latest.size !== ignoredDirs.size ||
        [...latest].some((dir) => !ignoredDirs.has(dir))
      )
        return false;
    }
    const items = [...watched];
    for (let i = 0; i < items.length; i += 32) {
      signal?.throwIfAborted();
      const checks = await Promise.all(
        items.slice(i, i + 32).map(async ([file, expected]) => {
          const now = await lstat(file, statOptions).catch((e) => {
            if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
            return null;
          });
          return signature(now) === expected;
        }),
      );
      if (checks.includes(false)) return false;
    }
    return true;
  }
  // A search view needs a stable name inventory, but only eligible text needs a private byte copy.
  function registerText(rel, meta) {
    if (files.size >= budget.files) throw new InputError('The project exceeds the search file limit.');
    files.set(rel, meta);
  }
  async function captureText(abs, rel, ensureFolder) {
    const handle = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await handle.stat(statOptions);
      watched.set(abs, signature(before));
      if (!before.isFile() || before.nlink !== 1n) {
        excluded.links++;
        return;
      }
      if (checkLegacyLimit && files.size >= inspectionLimits.files) throw new NeedRepositoryScope();
      if (files.size >= budget.files)
        throw new InputError('The project exceeds the search file limit.');
      const size = Number(before.size),
        stamp = fileStamp(before);
      if (storage) {
        sourceStamps.set(rel, stamp);
        const reliable = reusableIdentity(before);
        const prior =
          reliable && previous?.sourceStamps?.get(rel) === stamp ? previous.files.get(rel) : null;
        if (prior && (!prior.searchable || (prior.stored && storage.has(prior.hash)))) {
          if (prior.searchable) {
            if (total + size > budget.bytes)
              throw new InputError('The project exceeds the search text limit.');
            total += size;
            reuse.unchangedBytes += size;
          }
          registerText(rel, prior);
          reuse.unchangedFiles++;
          return;
        }
        const base =
          reliable && initial?.sourceStamps?.get(rel) === stamp ? initial.files.get(rel) : null;
        const shared = base && size <= textView.maxBytes && initial.searchBytes?.get(base.hash);
        if (shared && shared.byteLength === size) {
          const bytes = Buffer.from(shared);
          if (
            !bytes.includes(0) &&
            isUtf8(bytes) &&
            createHash('sha256').update(bytes).digest('hex') === base.hash
          ) {
            if (total + size > budget.bytes)
              throw new InputError('The project exceeds the search text limit.');
            total += size;
            await storage.put(base.hash, bytes, true);
            registerText(rel, { size, sqlite: false, searchable: true, hash: base.hash, stored: true });
            reuse.sharedFiles++;
            reuse.sharedBytes += size;
            return;
          }
        }
      }
      const head = Buffer.alloc(Math.min(size, 4096));
      let filled = 0;
      while (filled < head.length) {
        const { bytesRead } = await handle.read(head, filled, head.length - filled, filled);
        if (!bytesRead)
          throw new InputError('The project changed while opening. Open the folder again.');
        filled += bytesRead;
      }
      const sqlite = head.subarray(0, 16).toString() === 'SQLite format 3\0';
      if (size > textView.maxBytes || head.includes(0)) {
        registerText(rel, { size, sqlite, searchable: false });
        return;
      }
      const bytes = Buffer.alloc(size);
      head.copy(bytes);
      while (filled < bytes.length) {
        const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
        if (!bytesRead)
          throw new InputError('The project changed while opening. Open the folder again.');
        filled += bytesRead;
      }
      if (signature(await handle.stat(statOptions)) !== signature(before))
        throw new InputError('The project changed while opening. Open the folder again.');
      if (bytes.includes(0) || !isUtf8(bytes)) {
        registerText(rel, { size, searchable: false });
        return;
      }
      if (total + size > budget.bytes)
        throw new InputError('The project exceeds the search text limit.');
      const dest = path.join(root, rel);
      total += size;
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (storage) await storage.put(hash, bytes, initial?.files.get(rel)?.hash === hash);
      else {
        await ensureFolder();
        await writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
      }
      registerText(rel, {
        size,
        searchable: true,
        hash,
        ...(storage && { stored: true }),
      });
    } finally {
      await handle.close();
    }
  }
  let total = 0,
    inspected = 0;
  try {
    if (within(origin, parent))
      throw new InputError(
        'Choose a project below the temporary directory, or a separate project folder.',
      );
    await mkdir(root);
    if (decided) ignoredDirs = decided.ignored;
    else if ((await lstat(path.join(origin, '.git')).catch(() => null))?.isDirectory()) {
      checkLegacyLimit = true;
      const index = await lstat(path.join(origin, '.git', 'index')).catch(() => null);
      // A large index can avoid a speculative byte copy. Small checkouts take
      // their original single-pass path without starting Git or rewalking the tree.
      if (
        (index?.size > 256 * 1024 || versionBasis?.ignoredDirs || textView?.capture?.ignoredDirs) &&
        (await exceedsOriginalCapture(origin, privacy, signal))
      ) {
        ignoredDirs = await ignoredProjectDirectories(origin, signal);
        checkLegacyLimit = false;
      }
    }
    let reserved = 0,
      memory = 0;
    const captureOrder = [],
      waiters = [];
    async function acquire(size) {
      const weight = Math.min(size, 16 * 1024 * 1024);
      while (memory + weight > 16 * 1024 * 1024) await new Promise((resolve) => waiters.push(resolve));
      memory += weight;
      return () => {
        memory -= weight;
        for (const next of waiters.splice(0)) next();
      };
    }
    async function walk(folder, prefix, depth) {
      signal?.throwIfAborted();
      if (watched) watched.set(folder, signature(await lstat(folder, statOptions)));
      if (depth > budget.depth) throw new InputError('The project exceeds the supported folder depth.');
      const entries = (await readdir(folder, { withFileTypes: true })).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      const generated = generatedDirectories(entries);
      async function visit(entry) {
        signal?.throwIfAborted();
        inspected++;
        if (checkLegacyLimit && inspected > inspectionLimits.files * 4) throw new NeedRepositoryScope();
        if (inspected > budget.files * 4)
          throw new InputError('This folder has too many entries. Choose a smaller project.');
        if (
          !allowedName(entry.name) ||
          privacy.hides(prefix + entry.name) ||
          (entry.isDirectory() && (generated.has(entry.name) || ignoredDirs?.has(prefix + entry.name)))
        ) {
          excluded.ignored++;
          return;
        }
        if (entry.isSymbolicLink()) {
          excluded.links++;
          return;
        }
        const abs = path.join(folder, entry.name),
          rel = prefix + entry.name;
        if (textView && !textView.include(rel)) {
          excluded.ignored++;
          return;
        }
        const sidecar = /^(.*)-(?:wal|shm|journal)$/.exec(rel);
        if (sidecar && files.get(sidecar[1])?.sqlite) {
          excluded.ignored++;
          return;
        }
        if (!entry.isFile() && !entry.isDirectory()) {
          excluded.special++;
          return;
        }
        const resolved = await realpath(abs);
        if (!within(origin, resolved) || path.relative(abs, resolved) !== '') {
          excluded.links++;
          return;
        }
        if (entry.isDirectory()) {
          if (
            entry.name === 'venv' &&
            (await lstat(path.join(abs, 'pyvenv.cfg')).catch(() => null))?.isFile()
          ) {
            excluded.ignored++;
            return;
          }
          await walk(abs, rel + '/', depth + 1);
          return;
        }
        if (textView) {
          await captureText(abs, rel, ensureFolder);
          return;
        }
        const handle = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let releaseMemory,
          reservation = 0;
        let before,
          bytes,
          copied,
          isSqlite = false,
          isDuck = false;
        const out = path.join(root, rel);
        try {
          try {
            before = await handle.stat(statOptions);
            if (watched) watched.set(abs, signature(before));
            if (
              checkLegacyLimit &&
              (before.size > inspectionLimits.fileBytes ||
                total + reserved + Number(before.size) > inspectionLimits.bytes ||
                files.size >= inspectionLimits.files)
            )
              throw new NeedRepositoryScope();
            if (
              !before.isFile() ||
              before.size > budget.fileBytes ||
              total + reserved + Number(before.size) > budget.bytes ||
              files.size >= budget.files
            )
              throw new InputError(
                'The project exceeds the snapshot limit (' +
                  budget.files +
                  ' files, ' +
                  Math.round(budget.bytes / 1048576) +
                  ' MiB total, ' +
                  Math.round(budget.fileBytes / 1048576) +
                  ' MiB per file). Choose a smaller project folder.',
              );
            const prior = basis?.files.get(rel);
            if (
              prior &&
              !prior.sqlite &&
              !prior.duckdb &&
              !sidecar &&
              reusableIdentity(before) &&
              prior.size === Number(before.size) &&
              basis.captureStamps.get(rel) === fileStamp(before)
            ) {
              // File and directory stamps are revalidated together after the complete walk.
              // Byte and file limits count reused contents exactly as a physical copy.
              total += prior.size;
              files.set(rel, prior);
              captureStamps.set(rel, fileStamp(before));
              if (basis.sourceStamps?.has(rel)) {
                sourceStamps.set(rel, fileStamp(before));
                objectIds.set(rel, fileObjectId(before));
              }
              reusedVersionFiles.add(rel);
              reusedVersionBytes += prior.size;
              return;
            }
            reservation = Number(before.size);
            reserved += reservation;
            releaseMemory = await acquire(reservation);
            signal?.throwIfAborted();
            // Most project sources fit in one bounded read. Keep the header-only
            // path for large inputs and the consistent backup for SQLite.
            const prefix = Buffer.alloc(reservation <= 65536 ? reservation : 16);
            const head = prefix.subarray(0, 16);
            let prefixBytes = 0;
            while (prefixBytes < prefix.length) {
              const { bytesRead } = await handle.read(
                prefix,
                prefixBytes,
                prefix.length - prefixBytes,
                prefixBytes,
              );
              if (!bytesRead)
                throw new InputError('The project changed while opening. Open the folder again.');
              prefixBytes += bytesRead;
            }
            isSqlite = head.toString() === 'SQLite format 3\0';
            isDuck = before.size >= 4096 && head.toString('ascii', 8, 12) === 'DUCK';
            if (isSqlite) {
              for (const suffix of ['-wal', '-shm', '-journal']) {
                const stat = await lstat(abs + suffix, statOptions).catch((e) => {
                  if (e.code !== 'ENOENT') throw e;
                });
                if (stat && !stat.isFile())
                  throw new InputError('A database sidecar is not a regular project file.');
                if (watched && suffix !== '-shm') watched.set(abs + suffix, signature(stat));
              }
              await ensureFolder();
              bytes = await snapshotDatabase(
                abs,
                out,
                parent,
                Math.min(inspectionLimits.fileBytes, budget.bytes - total - reserved + reservation),
                signal,
              );
            } else if (reservation > streamThreshold) {
              await ensureFolder();
              copied = await copyAndHash(handle, out, reservation, signal);
              if (
                fileStamp(await handle.stat(statOptions)) !== fileStamp(before) ||
                path.relative(abs, await realpath(abs)) !== ''
              )
                throw new InputError('The project changed while opening. Open the folder again.');
              bytes = prefix;
            } else {
              bytes = prefix.length === reservation ? prefix : Buffer.alloc(reservation);
              if (bytes !== prefix) prefix.copy(bytes);
              let used = prefix.length;
              while (used < bytes.length) {
                const n = (await handle.read(bytes, used, bytes.length - used, used)).bytesRead;
                if (!n) break;
                used += n;
              }
              const after = await handle.stat(statOptions);
              if (
                used !== Number(before.size) ||
                fileStamp(after) !== fileStamp(before) ||
                path.relative(abs, await realpath(abs)) !== ''
              )
                throw new InputError('The project changed while opening. Open the folder again.');
            }
          } finally {
            await handle.close();
          }
          const size = copied ? reservation : bytes.length;
          if (total + reserved - reservation + size > budget.bytes)
            throw new InputError(
              'The project exceeds the snapshot limit. Choose a smaller project folder.',
            );
          reserved += size - reservation;
          reservation = size;
          const hash = copied?.hash ?? createHash('sha256').update(bytes).digest('hex');
          const compact = packed && !isSqlite && !isDuck && !copied && size <= 65536;
          if (compact) {
            await packed.put(rel, bytes, hash);
          } else if (!isSqlite && !copied) {
            await ensureFolder();
            await writeFile(out, bytes, { flag: 'wx' });
          }
          const executable = !!(before.mode & 0o111n) || bytes.subarray(0, 2).toString() === '#!';
          if (executable && !compact) await chmod(out, 0o700);
          if (files.size >= budget.files)
            throw new InputError(
              'The project exceeds the snapshot limit. Choose a smaller project folder.',
            );
          total += size;
          if (
            !isSqlite &&
            !isDuck &&
            before.nlink === 1n &&
            (copied ? copied.text : !bytes.includes(0) && isUtf8(bytes))
          ) {
            sourceStamps.set(rel, fileStamp(before));
            if (
              searchBytes &&
              size <= 65536 &&
              searchBytes.size < 4096 &&
              searchByteCount + bytes.length <= 6 * 1024 * 1024 &&
              !searchBytes.has(hash)
            ) {
              const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
              shared.set(bytes);
              searchBytes.set(hash, shared);
              searchByteCount += bytes.length;
            }
            const object = fileObjectId(before);
            if (object) objectIds.set(rel, object);
          }
          if (!isSqlite && !isDuck) captureStamps.set(rel, fileStamp(before));
          files.set(rel, {
            size,
            hash,
            executable,
            sqlite: isSqlite,
            ...(isDuck && { duckdb: true }),
          });
        } finally {
          reserved -= reservation;
          releaseMemory?.();
        }
      }
      let folderReady;
      const ensureFolder = () => (folderReady ??= mkdir(path.join(root, prefix), { recursive: true }));
      let batch = [];
      async function flush() {
        if (!batch.length) return;
        const results = await Promise.allSettled(batch.map(visit));
        batch = [];
        const failed = results.find((r) => r.status === 'rejected');
        if (failed) throw failed.reason;
      }
      for (const entry of entries) {
        if (!textView && entry.name.endsWith('.dockerignore')) buildRuleNames.add(prefix + entry.name);
        if (entry.isFile()) captureOrder.push(prefix + entry.name);
        // Directories and database sidecars are ordered barriers.
        if (!entry.isFile() || /-(?:wal|shm|journal)$/.test(entry.name)) {
          await flush();
          await visit(entry);
        } else {
          batch.push(entry);
          if (batch.length === 6) await flush();
        }
      }
      await flush();
    }
    await walk(origin, '', 0);
    if (packed) await packed.seal();
    if (projectPrivacy(origin).revision !== privacy.revision)
      throw new InputError('The project privacy policy changed while opening. Open the folder again.');
    if (watched) {
      // An early file may have changed while a later file was being copied. Directory stamps
      // also detect additions and removals that fall outside an individual open file handle.
      if (!(await current()))
        throw new InputError('The project changed while opening. Open the folder again.');
    }
    let closing;
    return {
      name: path.basename(origin),
      privacyRevision: privacy.revision,
      unavailableBuildRules: new Set([...buildRuleNames].filter((f) => !files.has(f)).map(buildRuleId)),
      origin,
      root,
      parent,
      lease,
      files: new Map(
        captureOrder.filter((name) => files.has(name)).map((name) => [name, files.get(name)]),
      ),
      sourceStamps,
      ...(searchBytes && { searchBytes }),
      ...(storage && { blobRoot: storage.root, reuse }),
      ...(packed && { commandInputs: packed }),
      ...(basis && { reusedVersionFiles, reusedVersionBytes }),
      captureStamps,
      objectIds,
      total,
      excluded,
      ignoredDirs,
      ...((textView || (stable && retainValidation)) && { isCurrent: current }),
      close: () => {
        searchBytes?.clear();
        return (closing ??= packed ? packed.close().finally(() => lease.release()) : lease.release());
      },
    };
  } catch (err) {
    try {
      await packed?.close();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
    if (err instanceof NeedRepositoryScope && !decided) {
      const ignored = await ignoredProjectDirectories(origin, signal);
      return captureProject(
        origin,
        { signal, stable, textView, retainValidation, versionBasis, commandInputs },
        { ignored },
      );
    }
    throw err;
  }
}
