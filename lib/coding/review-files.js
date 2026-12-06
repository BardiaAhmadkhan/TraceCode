import { projectPrivacy } from '../security/private-paths.js';
import { sourceMedia } from '../studio/source-media.js';
import path from 'node:path';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { structuredPatch } from 'diff';
import { editMap } from './edit-map.js';
import { allowedName, generatedDirectories, limits } from '../studio/snapshot.js';
import { checkedPath, readText, fileLimit } from './files.js';

const compareName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const missing = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';
function signature(root, file, buffer, remaining) {
  const full = checkedPath(root, file),
    fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error('The entry is no longer a regular file.');
    const header = Buffer.alloc(16);
    readSync(fd, header, 0, 16, 0);
    if (header.toString() === 'SQLite format 3\0') return { sqlite: true };
    const bytes = Number(stat.size);
    if (bytes > limits.fileBytes || bytes > remaining)
      throw new Error('File or scan size limit reached.');
    const hash = createHash('sha256');
    let used = 0;
    while (used < bytes) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, bytes - used), used);
      if (!n) break;
      hash.update(buffer.subarray(0, n));
      used += n;
    }
    const after = fstatSync(fd, { bigint: true }),
      linked = lstatSync(full, { bigint: true });
    if (
      used !== bytes ||
      after.size !== stat.size ||
      after.mtimeNs !== stat.mtimeNs ||
      after.ctimeNs !== stat.ctimeNs ||
      linked.dev !== stat.dev ||
      linked.ino !== stat.ino ||
      checkedPath(root, file) !== full
    )
      throw new Error('File changed during the scan.');
    return {
      size: bytes,
      hash: hash.digest('hex'),
      executable: !!(stat.mode & 0o111n) || header.subarray(0, 2).toString() === '#!',
    };
  } finally {
    closeSync(fd);
  }
}

export function scanChanges(snapshot) {
  const base = snapshot.files,
    live = new Map(),
    blocked = new Set(),
    reported = new Set(),
    databases = new Set(),
    problems = [],
    buffer = Buffer.allocUnsafe(65536);
  let skipped = 0,
    total = 0,
    visited = 0,
    exhausted = false;
  function skip(file, message) {
    blocked.add(file);
    if (reported.has(file)) return;
    reported.add(file);
    skipped++;
    if (problems.length < 8) problems.push({ file, message });
  }
  const visibility = projectPrivacy(snapshot.origin);
  function walk(folder, prefix, depth) {
    if (depth > limits.depth) {
      skip(prefix, 'Folder depth limit reached.');
      return;
    }
    let entries;
    try {
      if (path.relative(folder, realpathSync.native(folder)) !== '')
        throw new Error('Folder is linked.');
      entries = readdirSync(folder, { withFileTypes: true }).sort((a, b) =>
        compareName(a.name, b.name),
      );
    } catch {
      skip(prefix, 'Folder could not be read.');
      return;
    }
    const generated = generatedDirectories(entries);
    for (const entry of entries) {
      const file = prefix ? prefix + '/' + entry.name : entry.name;
      if (++visited > limits.files * 4) {
        exhausted = true;
        return;
      }
      if (visibility.hides(file)) {
        blocked.add(file);
        continue;
      }
      if (!allowedName(entry.name) || entry.name.startsWith('.tracecode-edit-')) continue;
      const abs = path.join(folder, entry.name);
      if (
        entry.isDirectory() &&
        (generated.has(entry.name) ||
          snapshot.ignoredDirs?.has(file) ||
          (entry.name === 'venv' &&
            lstatSync(path.join(abs, 'pyvenv.cfg'), { throwIfNoEntry: false })?.isFile()))
      ) {
        blocked.add(file);
        continue;
      }
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        blocked.add(file);
        if (base.has(file)) skip(file, 'Captured file was replaced by a link or special entry.');
        continue;
      }
      if (entry.isDirectory()) {
        walk(abs, file, depth + 1);
        if (exhausted) return;
        continue;
      }
      const sidecar = /^(.*)-(?:wal|shm|journal)$/.exec(file);
      if (sidecar && (databases.has(sidecar[1]) || base.get(sidecar[1])?.sqlite)) continue;
      if (live.size >= limits.files) {
        exhausted = true;
        return;
      }
      try {
        const current = signature(snapshot.origin, file, buffer, limits.bytes - total);
        if (current.sqlite) {
          databases.add(file);
          blocked.add(file);
          continue;
        }
        live.set(file, current);
        total += current.size;
      } catch (e) {
        skip(file, e.code ? 'File could not be read consistently.' : e.message);
      }
    }
  }
  walk(snapshot.origin, '', 0);
  if (blocked.has(''))
    throw new Error('The project folder could not be read. Reopen it or try scanning again.');
  if (exhausted) skip('', 'The project entry limit was reached. Missing paths could not be confirmed.');
  const added = [],
    deleted = [],
    changes = [];
  for (const [file, after] of live) {
    const before = base.get(file);
    if (before?.sqlite) {
      databases.add(file);
      continue;
    }
    if (!before) added.push({ kind: 'added', file, after });
    else if (before.hash !== after.hash || before.executable !== after.executable)
      changes.push({ kind: 'modified', file, before, after });
  }
  if (!exhausted)
    for (const [file, before] of base) {
      if (visibility.hides(file)) continue;
      if (before.sqlite) {
        databases.add(file);
        continue;
      }
      if (live.has(file)) continue;
      let cursor = file;
      while (cursor && !blocked.has(cursor))
        cursor = cursor.includes('/') ? cursor.slice(0, cursor.lastIndexOf('/')) : '';
      if (!cursor) deleted.push({ kind: 'deleted', file, before });
      else if (!databases.has(cursor))
        skip(cursor, 'A previously captured path is no longer a reviewable regular file or folder.');
    }
  const byHash = (list) => {
    const groups = new Map();
    for (const c of list) {
      const h = (c.after ?? c.before).hash;
      const existing = groups.get(h);
      if (existing) existing.push(c);
      else groups.set(h, [c]);
    }
    return groups;
  };
  const adds = byHash(added),
    deletes = byHash(deleted),
    paired = new Set();
  for (const [hash, a] of adds) {
    const d = deletes.get(hash);
    if (a.length === 1 && d?.length === 1 && !skipped) {
      paired.add(a[0]);
      paired.add(d[0]);
      changes.push({
        kind: 'moved',
        file: a[0].file,
        from: d[0].file,
        before: d[0].before,
        after: a[0].after,
      });
    }
  }
  changes.push(...added.filter((c) => !paired.has(c)), ...deleted.filter((c) => !paired.has(c)));
  changes.sort((a, b) => compareName(a.file, b.file));
  const counts = { modified: 0, added: 0, deleted: 0, moved: 0 };
  for (const c of changes) counts[c.kind]++;
  return {
    id: randomBytes(12).toString('hex'),
    at: Date.now(),
    changes,
    counts,
    coverage: { checked: live.size, bytes: total, databases: databases.size, skipped, problems },
  };
}

export function reviewPage(scan, { id, search = '', kind = 'all', offset = 0 } = {}) {
  if (!scan || (id && scan.id !== id))
    throw new Error('The change list was refreshed. Scan the working folder again.');
  if (
    typeof search !== 'string' ||
    search.length > 512 ||
    !['all', 'modified', 'added', 'deleted', 'moved'].includes(kind) ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new Error('Invalid change filter.');
  const needle = search.toLowerCase();
  const found = scan.changes.filter(
    (c) =>
      (kind === 'all' || c.kind === kind) &&
      (!needle || c.file.toLowerCase().includes(needle) || c.from?.toLowerCase().includes(needle)),
  );
  return {
    id: scan.id,
    at: scan.at,
    counts: scan.counts,
    coverage: scan.coverage,
    total: scan.changes.length,
    matching: found.length,
    offset,
    files: found
      .slice(offset, offset + 60)
      .map(({ kind, file, from }) => ({ kind, file, ...(from && { from }) })),
  };
}
export function findChange(scan, id, file) {
  if (!scan || id !== scan.id) throw new Error('The review has changed. Scan the folder again.');
  const change = scan.changes.find((c) => c.file === file);
  if (!change) throw new Error('Choose a file from this review.');
  return change;
}
const stale = () =>
  new Error('The working file changed after this scan. Scan again for current evidence.');
function assertAbsent(origin, file) {
  const full = path.join(origin, file);
  try {
    lstatSync(full);
  } catch (e) {
    if (missing(e)) return;
    throw e;
  }
  throw stale();
}
export function compareChange(snapshot, c) {
  if (c.kind === 'deleted' || c.from) assertAbsent(snapshot.origin, c.from ?? c.file);
  if (c.after) {
    let actual;
    try {
      actual = signature(snapshot.origin, c.file, Buffer.allocUnsafe(65536), limits.fileBytes);
    } catch {
      throw stale();
    }
    if (actual.hash !== c.after.hash || actual.executable !== c.after.executable) throw stale();
  }
  const oldFile = c.from ?? c.file;
  const info = {
    kind: c.kind,
    file: c.file,
    from: c.from,
    oldBytes: c.before?.size,
    newBytes: c.after?.size,
    modeChanged: !!(c.before && c.after && c.before.executable !== c.after.executable),
  };
  const left = sourceMedia(oldFile, c.before),
    right = sourceMedia(c.file, c.after);
  if (left || right) {
    info.media = { left, right };
    if ((right ?? left).mime !== 'image/svg+xml') return { ...info, format: 'media', edits: [] };
  }
  if (c.before && c.after && c.before.hash === c.after.hash)
    return { ...info, format: 'identical', hunks: [], edits: [], plus: 0, minus: 0 };
  if (Math.max(c.before?.size ?? 0, c.after?.size ?? 0) > fileLimit)
    return { ...info, format: 'large', edits: [] };
  let old = '',
    current = '';
  try {
    if (c.before) {
      const v = readText(snapshot.root, oldFile);
      if (v.hash !== c.before.hash) throw stale();
      old = v.text;
    }
    if (c.after) {
      const v = readText(snapshot.origin, c.file);
      if (v.hash !== c.after.hash) throw stale();
      current = v.text;
    }
  } catch (e) {
    if (/UTF-8|encoded data was not valid/i.test(e.message))
      return { ...info, format: 'binary', edits: [] };
    throw e;
  }
  const patch = structuredPatch(oldFile, c.file, old, current, '', '', {
    context: 3,
    timeout: 900,
    maxEditLength: 14000,
  });
  if (!patch) return { ...info, format: 'complex', edits: [] };
  const hunks = [],
    edits = [];
  let plus = 0,
    minus = 0,
    displayed = 0,
    chars = 0,
    omitted = 0,
    shortened = 0;
  for (const h of patch.hunks) {
    let left = h.oldStart,
      right = h.newStart;
    const rows = [];
    for (const line of h.lines) {
      const sign = line[0];
      if (sign === '\\') continue;
      const l = sign === '+' ? null : left++,
        r = sign === '-' ? null : right++;
      if (sign === '+') plus++;
      if (sign === '-') {
        minus++;
        if (edits.at(-1)?.last === l - 1) edits.at(-1).last = l;
        else edits.push({ first: l, last: l });
      }
      if (displayed >= 800 || chars >= 110000) {
        omitted++;
        continue;
      }
      const text = line.slice(1).replace(/\r$/, '');
      const cut = text.length > 800;
      rows.push({ sign, old: l, new: r, text: cut ? text.slice(0, 799) + '…' : text });
      if (cut) shortened++;
      displayed++;
      chars += Math.min(800, text.length);
    }
    if (rows.length) hunks.push({ oldStart: h.oldStart, newStart: h.newStart, rows });
  }
  if (c.after && readText(snapshot.origin, c.file).hash !== c.after.hash) throw stale();
  return {
    ...info,
    format: 'text',
    hunks,
    edits,
    plus,
    minus,
    omitted,
    shortened,
    editMap: editMap(
      old,
      current,
      patch,
      hunks.map((h) => h.rows.length),
    ),
  };
}
