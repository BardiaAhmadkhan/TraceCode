import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createTwoFilesPatch } from 'diff';
import { checkedPath, digest, fileLimit, readText } from './files.js';

export function openSource(p, file) {
  if (!p.snapshot.files.has(file) && p.workingFile !== file)
    throw new Error('Select a captured file or a file included in the current request.');
  const { text, hash } = readText(p.snapshot.origin, file, { singleLink: true });
  const bom = text.startsWith('\uFEFF'),
    eol = text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  return { file, hash, text: text.replace(/^\uFEFF/, ''), bom, eol };
}
export function saveSource(p, { file, hash, text }) {
  if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > fileLimit)
    throw new Error('The editor supports UTF-8 files up to 2 MiB.');
  const old = openSource(p, file);
  if (old.hash !== hash)
    throw new Error(
      'The file changed on disk. Your draft is still open. Review the difference before saving.',
    );
  // A textarea normalizes newlines. Preserve original per-line endings wherever the original line survives.
  const before = old.text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [];
  const original = old.text.split(/\r\n|[\r\n]/),
    edited = text.split(/\r\n|[\r\n]/);
  let prefix = 0,
    suffix = 0;
  while (prefix < original.length && prefix < edited.length && original[prefix] === edited[prefix])
    prefix++;
  while (
    suffix < original.length - prefix &&
    suffix < edited.length - prefix &&
    original.at(-1 - suffix) === edited.at(-1 - suffix)
  )
    suffix++;
  const data = Buffer.from(
    (old.bom ? '\uFEFF' : '') +
      edited
        .map((v, i) => {
          if (i === edited.length - 1) return v;
          const j =
            i < prefix
              ? i
              : i >= edited.length - suffix
                ? original.length - (edited.length - i)
                : original.length === edited.length
                  ? i
                  : -1;
          return v + (before[j]?.match(/(?:\r\n|\r|\n)$/)?.[0] ?? old.eol);
        })
        .join(''),
  );
  return commitSource(p, file, hash, data);
}
export function saveExactSource(p, { file, hash, text }) {
  if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > fileLimit)
    throw Error('Choose a supported UTF-8 edit.');
  if (openSource(p, file).hash !== hash)
    throw Error('The file changed after the edit was prepared. Read the current lines and retry.');
  return commitSource(p, file, hash, Buffer.from(text));
}
function commitSource(p, file, hash, data) {
  const name = checkedPath(p.snapshot.origin, file),
    st = lstatSync(name);
  if (!st.isFile() || st.nlink > 1)
    throw new Error('The editor requires a regular, single-link source file.');
  if (data.length > fileLimit) throw new Error('The encoded file exceeds 2 MiB.');
  if (digest(data) === hash) return { hash };
  const temp = path.join(path.dirname(name), '.tracecode-edit-' + randomBytes(12).toString('hex'));
  const fd = openSync(temp, 'wx', st.mode);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(temp, st.mode);
    if (openSource(p, file).hash !== hash)
      throw new Error('A concurrent edit reached disk. Your draft is still open.');
    renameSync(temp, name);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
  return { hash: digest(data) };
}
export function sourceDiff(p, file, draft) {
  if (!p.snapshot.files.has(file) && p.workingFile !== file)
    throw new Error('Select a captured file or a file included in the current request.');
  const base =
    draft === undefined
      ? p.snapshot.files.has(file)
        ? readText(p.snapshot.root, file).text
        : ''
      : openSource(p, file).text;
  let live;
  if (draft !== undefined) {
    if (typeof draft !== 'string' || Buffer.byteLength(draft) > fileLimit)
      throw new Error('The draft is too large.');
    live = draft;
  } else
    try {
      live = readText(p.snapshot.origin, file).text;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      live = '';
    }
  if (base === live) return { file, changed: false, diff: '' };
  const diff = createTwoFilesPatch(
    file,
    file,
    base,
    live,
    draft === undefined ? 'captured' : 'disk',
    draft === undefined ? 'working file' : 'draft',
    { context: 3, timeout: 900, maxEditLength: 12000 },
  );
  return {
    file,
    changed: true,
    diff: (diff ?? 'The change exceeds the inline difference limit.').slice(0, 96000),
    partial: !diff || diff.length > 96000,
  };
}
