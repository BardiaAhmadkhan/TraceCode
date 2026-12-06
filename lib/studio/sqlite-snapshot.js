import path from 'node:path';
import { constants } from 'node:fs';
import { open, lstat, mkdtemp, rm, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';

// Copy the database and its journals across the same stable interval. SQLite may recover
// or rebuild its shared-memory index on the private copy, including for a read-only checkout.
export async function snapshotDatabase(source, out, parent, limit, signal) {
  const folder = await mkdtemp(path.join(parent, 'sqlite-input-')),
    base = path.join(folder, 'source.db');
  const parts = ['', '-wal', '-journal'];
  async function stamp(name) {
    try {
      const s = await lstat(name, { bigint: true });
      if (!s.isFile()) throw Error('A database journal is not a regular file.');
      return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String).join('/');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  async function copy(suffix, save) {
    const from = await open(source + suffix, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let to;
    try {
      if (save) to = await open(base + suffix, 'w', 0o600);
      const hash = createHash('sha256'),
        buffer = Buffer.alloc(256 * 1024);
      let bytes = 0;
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead: n } = await from.read(buffer);
        if (!n) break;
        bytes += n;
        if (bytes > limit) throw Error('A database or its journal exceeds the snapshot limit.');
        const b = buffer.subarray(0, n);
        hash.update(b);
        if (to) await to.writeFile(b);
      }
      return hash.digest('hex');
    } finally {
      await from.close();
      await to?.close();
    }
  }
  try {
    let stable = false;
    for (let attempt = 0; attempt < 3 && !stable; attempt++) {
      const stamps = await Promise.all(parts.map((s) => stamp(source + s)));
      if (!stamps[0]) throw Error('Database disappeared while capturing it.');
      const copied = [];
      for (const [i, s] of parts.entries()) {
        if (stamps[i]) copied[i] = await copy(s, true);
        else await rm(base + s, { force: true });
      }
      stable = true;
      for (const [i, s] of parts.entries()) {
        if (
          stamps[i] !== (await stamp(source + s)) ||
          (stamps[i] && copied[i] !== (await copy(s, false)))
        ) {
          stable = false;
          break;
        }
      }
      if (stable)
        stable = (await Promise.all(parts.map((s) => stamp(source + s)))).every(
          (x, i) => x === stamps[i],
        );
    }
    if (!stable)
      throw Error('The database changed while it was captured. Retry after its write completes.');
    const db = new DatabaseSync(base, { allowExtension: false });
    try {
      const page = db.prepare('PRAGMA page_size').get().page_size;
      if (page * db.prepare('PRAGMA page_count').get().page_count > limit)
        throw Error('SQLite backup exceeds the project limit.');
      await backup(db, out, {
        rate: 512,
        progress({ totalPages }) {
          signal?.throwIfAborted();
          if (totalPages * page > limit) throw Error('SQLite backup exceeds the project limit.');
        },
      });
    } finally {
      db.close();
    }
    const final = new DatabaseSync(out);
    try {
      final.exec('PRAGMA journal_mode=DELETE');
    } finally {
      final.close();
    }
    return readFile(out);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
