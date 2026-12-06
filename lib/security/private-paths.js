import path from 'node:path';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';

export const privateListName = '.tracecodeignore';
const empty = Object.freeze({ revision: 'absent', hides: () => false });
const cache = new Map();
const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
const stamp = (s) => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join('/');
const problem = () =>
  Error(
    'TraceCode could not verify .tracecodeignore. Use one literal project-relative file or folder per line.',
  );

// Read only the owner's root-level declaration. A changed, invalid or linked policy may
// never silently turn protected paths into readable ones. Keep no file contents in the cache.
export function projectPrivacy(root) {
  const file = path.join(root, privateListName);
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) {
    cache.delete(file);
    return empty;
  }
  if (!st.isFile() || st.nlink !== 1n || st.size > 32768n) throw problem();
  const revision = stamp(st),
    old = cache.get(file);
  if (old?.revision === revision) return old;
  const fd = openSync(
    file,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  const entries = new Set();
  try {
    if (stamp(fstatSync(fd, { bigint: true })) !== revision) throw problem();
    const data = Buffer.alloc(Number(st.size));
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) throw problem();
      offset += n;
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== revision || !isUtf8(data)) throw problem();
    for (const raw of data
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .split(/\r\n|[\r\n]/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const rel = line.replace(/^\.\//, '').replace(/\/$/, '');
      if (
        entries.size >= 256 ||
        rel.length > 1800 ||
        rel.startsWith('!') ||
        /[\x00-\x1f\x7f:*?"<>|\\]/.test(rel) ||
        rel.split('/').some((x) => !x || x === '.' || x === '..' || /[. ]$/.test(x))
      )
        throw problem();
      entries.add(normalize(rel));
    }
    if (stamp(lstatSync(file, { bigint: true })) !== revision) throw problem();
  } finally {
    closeSync(fd);
  }
  const policy = {
    revision,
    hides(rel) {
      let name = normalize(rel);
      if (entries.has(name.replace(/-(?:wal|shm|journal)$/, ''))) return true;
      while (name) {
        if (entries.has(name)) return true;
        const slash = name.lastIndexOf('/');
        if (slash < 0) break;
        name = name.slice(0, slash);
      }
      return false;
    },
  };
  if (cache.size >= 32) cache.delete(cache.keys().next().value);
  cache.set(file, policy);
  return policy;
}
export function assertPublicPath(root, file) {
  if (normalize(file) === privateListName || projectPrivacy(root).hides(file))
    throw Error('This path is private under the project’s .tracecodeignore policy.');
}
