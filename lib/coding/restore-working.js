import { assertPublicPath, projectPrivacy } from '../security/private-paths.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  constants,
  existsSync,
  openSync,
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { allowedName, within, limits as captureLimits, fileStamp } from '../studio/snapshot.js';
const digest = (b) => createHash('sha256').update(b).digest('hex');
const inspect = (f) => {
  try {
    return lstatSync(f);
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    return null;
  }
};
function pathFor(root, file) {
  assertPublicPath(root, file);
  const parts = file.split('/');
  if (!parts.length || parts.some((p) => !p || p === '.' || p === '..' || !allowedName(p)))
    throw Error('Invalid saved file path.');
  const full = path.join(root, ...parts);
  if (!within(root, full)) throw Error('A saved path is outside the project.');
  let at = root;
  for (const part of parts) {
    at = path.join(at, part);
    const st = inspect(at);
    if (!st) break;
    if (st.isSymbolicLink() || path.relative(at, realpathSync.native(at)))
      throw Error('A project path is now a link: ' + file);
  }
  return full;
}
function raw(file) {
  const st = inspect(file);
  if (!st) return null;
  if (!st.isFile()) return { directory: st.isDirectory() };
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true }),
      size = Number(before.size);
    if (!before.isFile() || size > captureLimits.fileBytes)
      throw Error('A working file exceeds the restore limit.');
    const hash = createHash('sha256'),
      chunk = Buffer.allocUnsafe(Math.min(65536, size));
    let executable = !!(before.mode & 0o111n);
    for (let at = 0; at < size;) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - at), at);
      if (!n) throw Error('A working file changed during restore.');
      if (!at && n >= 2 && chunk[0] === 35 && chunk[1] === 33) executable = true;
      hash.update(chunk.subarray(0, n));
      at += n;
    }
    if (
      fileStamp(before) !== fileStamp(fstatSync(fd, { bigint: true })) ||
      fileStamp(before) !== fileStamp(lstatSync(file, { bigint: true }))
    )
      throw Error('A working file changed during restore.');
    return { hash: hash.digest('hex'), size, mode: Number(before.mode & 0o777n), executable };
  } finally {
    closeSync(fd);
  }
}
function rawMatch(d, hash, executable) {
  return (
    !!d?.hash && d.hash === hash && (process.platform === 'win32' || d.executable === !!executable)
  );
}
function coldDatabase(full) {
  for (const ext of ['-wal', '-shm', '-journal', '.wal'])
    if (inspect(full + ext))
      throw Error('Close the database and checkpoint it before restoring ' + path.basename(full) + '.');
}
function stageRoot(root, token) {
  if (
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(token) ||
    path.relative(root, realpathSync.native(root))
  )
    throw Error('The restore workspace changed.');
  const folder = path.join(root, '.tracecode-edit-restore-' + token);
  const st = inspect(folder);
  if (
    st &&
    (!st.isDirectory() || st.isSymbolicLink() || path.relative(realpathSync.native(folder), folder))
  )
    throw Error('The restore staging directory changed.');
  return folder;
}
const restoreFolders = ['before', 'after', 'created'];
function ownedStage(root, job, allowIncomplete = false) {
  const temp = stageRoot(root, job.token);
  if (!inspect(temp)) return null;
  const marker = path.join(temp, '.owner'),
    st = inspect(marker);
  if (
    !st?.isFile() ||
    st.isSymbolicLink() ||
    st.size > 192 ||
    readFileSync(marker, 'utf8') !== job.owner + '/' + job.token
  ) {
    if (allowIncomplete) return null;
    throw Error('The restore workspace belongs to another operation.');
  }
  for (const entry of readdirSync(temp, { withFileTypes: true })) {
    if (entry.name === '.owner') continue;
    const child = path.join(temp, entry.name);
    if (
      !restoreFolders.includes(entry.name) ||
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      path.relative(realpathSync.native(child), child)
    ) {
      throw Error('The restore workspace contains an unexpected path.');
    }
    for (const item of readdirSync(child, { withFileTypes: true })) {
      const index = Number(item.name);
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= job.entries.length ||
        String(index) !== item.name ||
        !item.isFile() ||
        item.isSymbolicLink()
      ) {
        throw Error('The restore workspace contains an unexpected file.');
      }
    }
  }
  return temp;
}
function transferExclusive(src, dest) {
  try {
    linkSync(src, dest);
  } catch (e) {
    if (!['ENOTSUP', 'EPERM', 'EXDEV', 'EACCES'].includes(e.code)) throw e;
    copyFileSync(src, dest, constants.COPYFILE_EXCL);
  }
}
const identity = (st) => String(st.dev) + ':' + String(st.ino);
function installedByRestore(temp, i, full) {
  const live = inspect(full);
  if (!live?.isFile() || live.isSymbolicLink()) return false;
  const st = lstatSync(full, { bigint: true }),
    staged = path.join(temp, 'after', String(i)),
    record = path.join(temp, 'created', String(i));
  if (
    existsSync(staged) &&
    st.ino !== 0n &&
    identity(st) === identity(lstatSync(staged, { bigint: true }))
  )
    return true;
  return existsSync(record) && readFileSync(record, 'utf8') === identity(st);
}
function install(temp, i, full) {
  const file = path.join(temp, 'after', String(i));
  try {
    linkSync(file, full);
    return;
  } catch (e) {
    if (!['ENOTSUP', 'EPERM', 'EXDEV', 'EACCES'].includes(e.code)) throw e;
  }
  const fd = openSync(full, 'wx', inspect(file).mode & 0o777);
  try {
    writeFileSync(path.join(temp, 'created', String(i)), identity(fstatSync(fd, { bigint: true })), {
      flag: 'wx',
      mode: 0o600,
    });
    writeFileSync(fd, readFileSync(file));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function removeEmptyTree(root, dir) {
  if (!within(root, dir) || dir === root) throw Error('Invalid directory transition.');
  const st = inspect(dir);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) throw Error('A path was changed outside TraceCode.');
  for (const name of readdirSync(dir)) {
    if (!allowedName(name)) throw Error('A protected file is inside a folder being replaced.');
    const child = path.join(dir, name);
    assertPublicPath(root, path.relative(root, child).split(path.sep).join('/'));
    if (inspect(child)?.isDirectory() && !inspect(child).isSymbolicLink()) removeEmptyTree(root, child);
    else throw Error('A folder being replaced contains unsaved or excluded files.');
  }
  rmdirSync(dir);
}
export function restorePlanData(root, before, after) {
  const privacy = projectPrivacy(root);
  const entries = [];
  for (const file of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (privacy.hides(file)) continue;
    const a = before.get(file),
      b = after.get(file);
    if (a?.[0] === b?.[0] && a?.[2] === b?.[2]) continue;
    const full = pathFor(root, file),
      live = raw(full);
    if (a?.[3] || b?.[3] || /\.(?:duckdb|ddb)$/i.test(file)) coldDatabase(full);
    if (a && (!live?.hash || (!a[3] && !rawMatch(live, a[0], a[2]))))
      throw Error('The working file changed. Review the restore again: ' + file);
    if (!a && live?.hash) throw Error('A new working file must be saved before restoring: ' + file);
    entries.push({
      file,
      before: live?.hash ?? null,
      mode: live?.mode ?? null,
      after: b?.[0] ?? null,
      size: b?.[1] ?? 0,
      executable: !!b?.[2],
      database: !!(a?.[3] || b?.[3]),
    });
  }
  return entries;
}
export function stageRestore(root, job, blob) {
  const temp = stageRoot(root, job.token);
  mkdirSync(temp, { mode: 0o700 });
  writeFileSync(path.join(temp, '.owner'), job.owner + '/' + job.token, { flag: 'wx', mode: 0o600 });
  for (const dirname of restoreFolders) mkdirSync(path.join(temp, dirname), { mode: 0o700 });
  for (const [i, e] of job.entries.entries())
    if (e.after) {
      const data = blob(e.after, e.size);
      if (digest(data) !== e.after) throw Error('A stored file failed validation.');
      const f = path.join(temp, 'after', String(i));
      writeFileSync(f, data, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32')
        chmodSync(f, e.executable ? (e.mode ?? 0o644) | 0o100 : (e.mode ?? 0o644) & ~0o111);
    }
}
export function applyWorking(root, job) {
  const temp = ownedStage(root, job);
  if (!temp) throw Error('The restore workspace is unavailable.');
  // Move only confirmed files. Validate the actual displaced bytes again after the atomic rename.
  for (const [i, e] of job.entries.entries())
    if (e.before) {
      const full = pathFor(root, e.file);
      if (e.database) coldDatabase(full);
      const old = raw(full);
      if (old?.hash !== e.before || old.mode !== e.mode)
        throw Error('A working file changed during restore: ' + e.file);
      const saved = path.join(temp, 'before', String(i));
      renameSync(full, saved);
      if (raw(saved)?.hash !== e.before) throw Error('A file changed while being preserved: ' + e.file);
    }
  for (const [i, e] of job.entries.entries())
    if (e.after) {
      const full = pathFor(root, e.file);
      if (inspect(full)?.isDirectory()) removeEmptyTree(root, full);
      mkdirSync(path.dirname(full), { recursive: true });
      pathFor(root, e.file);
      install(temp, i, full);
      if (!rawMatch(raw(full), e.after, e.executable))
        throw Error('The restored bytes differ for ' + e.file);
    }
}
export function undoPartial(root, job) {
  const temp = ownedStage(root, job);
  if (!temp) return;
  // A missing backup means the original move never happened (or was already undone).
  // Only unlink an installed file when its bytes still match the version we wrote.
  const conflicts = [];
  for (const [i, e] of [...job.entries.entries()].reverse()) {
    if (!e.after) continue;
    const full = pathFor(root, e.file),
      old = path.join(temp, 'before', String(i)),
      live = raw(full);
    if (e.before && !existsSync(old)) continue;
    if (!installedByRestore(temp, i, full)) {
      if (e.before && live?.hash) conflicts.push(e.file);
      continue;
    }
    if (live?.hash === e.after) unlinkSync(full);
    else if (live?.hash) conflicts.push(e.file);
  }
  for (const [i, e] of job.entries.entries())
    if (e.before) {
      const backup = path.join(temp, 'before', String(i));
      if (!existsSync(backup)) continue;
      const full = pathFor(root, e.file);
      try {
        if (inspect(full)?.isDirectory()) removeEmptyTree(root, full);
        if (inspect(full)) {
          if (raw(full)?.hash === raw(backup)?.hash) {
            unlinkSync(backup);
            continue;
          }
          throw Error('occupied');
        }
        mkdirSync(path.dirname(full), { recursive: true });
        pathFor(root, e.file);
        transferExclusive(backup, full);
        unlinkSync(backup);
      } catch {
        conflicts.push(e.file);
      }
    }
  if (conflicts.length)
    throw Error(
      'Later edits were preserved. Resolve the conflicting paths before retrying restore recovery: ' +
        [...new Set(conflicts)].slice(0, 5).join(', ') +
        '. The pre-restore version is saved in history.',
    );
}
export function clearRestoreStage(root, job, allowIncomplete = false) {
  const temp = ownedStage(root, job, allowIncomplete);
  if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
export function restoreToken() {
  return randomUUID();
}
