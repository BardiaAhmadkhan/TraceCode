import { assertPublicPath } from '../security/private-paths.js';
import path from 'node:path';
import { constants, openSync, closeSync, fstatSync, lstatSync, realpathSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { allowedName, within, limits, fileStamp } from '../studio/snapshot.js';

export const sourceName =
  /(?:\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|kts|cs|fs|vb|php|swift|c|h|cc|cxx|cpp|hpp|gd|gdshader|tscn|scala|sql|vue|svelte|astro|html?|css|scss|sass|less|sh|ps1|lua|r|dart|exs?|erl|clj|hs|ml|ya?ml|toml|json|md|rst|txt|csv|tsv|xml|cmake|gradle|proto)|(?:^|\/)(?:README|Dockerfile|Makefile|go\.mod|go\.work|CMakeLists\.txt))$/i;
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const linesOf = (text) => text.replace(/^\uFEFF/, '').split(/\r\n|[\n\r\u2028\u2029]/);
export const fileLimit = 2 * 1024 * 1024;

export function checkedPath(root, file) {
  if (
    typeof file !== 'string' ||
    !file ||
    file.length > 2048 ||
    file.split('/').some((part) => !part || part === '.' || part === '..' || !allowedName(part))
  )
    throw new Error('Choose a project source file.');
  assertPublicPath(root, file);
  const name = path.join(root, file);
  if (!within(root, name) || path.relative(name, realpathSync.native(name)) !== '')
    throw new Error('The file path changed after the project opened.');
  return name;
}

export function readText(root, file, { singleLink = false, maxBytes = fileLimit } = {}) {
  const name = checkedPath(root, file);
  if (!lstatSync(name).isFile()) throw Error('Choose a regular project file.');
  const fd = openSync(
    name,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = fstatSync(fd, { bigint: true });
    if (singleLink && before.nlink !== 1n) throw Error('Choose a regular project file.');
    if (!before.isFile() || before.size > fileLimit)
      throw new Error('This file exceeds the text viewer limit.');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || before.size > maxBytes)
      throw Error('The inspection input exceeds its remaining byte budget.');
    const bytes = Buffer.alloc(Number(before.size));
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) throw Error('The source changed during this read.');
      used += n;
    }
    const after = fstatSync(fd, { bigint: true }),
      linked = lstatSync(name, { bigint: true });
    if (
      bytes.length > fileLimit ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size ||
      linked.dev !== before.dev ||
      linked.ino !== before.ino ||
      (singleLink && after.nlink !== 1n) ||
      path.relative(name, realpathSync.native(name)) !== ''
    )
      throw new Error('The source changed during this read.');
    if (bytes.includes(0)) throw new Error('Choose a UTF-8 text file.');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, hash: digest(bytes), size: bytes.length };
  } finally {
    closeSync(fd);
  }
}

export function revisionText(view, file, hash) {
  const retained = view.texts?.get(hash);
  return retained === undefined ? verifiedText(view.root, file, hash) : retained;
}
export function verifiedText(root, file, hash) {
  const result = readText(root, file, { singleLink: true });
  if (result.hash !== hash)
    throw new Error('Source changed. Reopen the folder to capture the current lines.');
  return result.text;
}

export function verifyAsset(root, { file, hash, bytes }) {
  const full = checkedPath(root, file);
  const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || Number(st.size) !== bytes || bytes > limits.fileBytes)
      throw Error('The selected file changed. Select its current version.');
    const sum = createHash('sha256'),
      buffer = Buffer.allocUnsafe(Math.min(65536, bytes));
    for (let at = 0; at < bytes;) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, bytes - at), at);
      if (!count) throw Error('The selected file became unavailable.');
      sum.update(buffer.subarray(0, count));
      at += count;
    }
    if (
      sum.digest('hex') !== hash ||
      fileStamp(st) !== fileStamp(fstatSync(fd, { bigint: true })) ||
      fileStamp(st) !== fileStamp(lstatSync(checkedPath(root, file), { bigint: true }))
    )
      throw Error('The selected file changed. Select its current version.');
  } finally {
    closeSync(fd);
  }
}
