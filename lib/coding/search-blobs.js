import path from 'node:path';
import { SearchPages } from './search-pages.js';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { allocateLease } from '../studio/leases.js';

// A search turn owns this store. File names and page cursors remain specific to
// their immutable views. Only equal verified contents share a physical file.
export class SearchBlobs {
  static async open(files) {
    const lease = await allocateLease();
    const root = path.join(lease.dir, 'blobs');
    try {
      await mkdir(root, { mode: 0o700 });
      return new SearchBlobs(root, lease, files);
    } catch (error) {
      await lease.release();
      throw error;
    }
  }
  constructor(root, lease, files) {
    this.root = root;
    this.lease = lease;
    this.files = new Map();
    this.pages = new SearchPages(files);
    this.written = 0;
    this.writtenBytes = 0;
  }
  has(hash) {
    return this.files.has(hash);
  }
  async put(hash, bytes, captured = false) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw Error('Invalid search content digest.');
    let pending = this.files.get(hash);
    if (!pending) {
      if (captured && this.pages.add(hash, bytes)) {
        this.files.set(hash, true);
        return;
      }
      const name = path.join(this.root, hash);
      pending = writeFile(name, bytes, { flag: 'wx', mode: 0o600 }).then(() => {
        this.written++;
        this.writtenBytes += bytes.length;
      });
      this.files.set(hash, pending);
      try {
        await pending;
        this.files.set(hash, true);
      } catch (error) {
        this.files.delete(hash);
        if (error.code !== 'EEXIST') await unlink(name).catch(() => {});
        throw error;
      }
    } else await pending;
  }
  async retain(views) {
    const used = new Set();
    for (const view of views)
      for (const m of view.snapshot.files.values()) if (m.stored) used.add(m.hash);
    for (const hash of this.files.keys())
      if (!used.has(hash)) {
        if (!this.pages.drop(hash))
          await unlink(path.join(this.root, hash)).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
          });
        this.files.delete(hash);
      }
  }
  async close() {
    try {
      await this.lease.release();
    } finally {
      this.files.clear();
      this.pages.clear();
    }
  }
}
