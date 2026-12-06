import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { constants, fstatSync, lstatSync, readSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

const pageSize = 256 * 1024;
const mismatch = () =>
  Error('The project copy no longer matches the reviewed files. Prepare the command again.');
const stamp = (s) => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join('/');
const hash = (b) => createHash('sha256').update(b).digest('hex');

// Only private, verified command inputs use this representation. The immutable index
// maps a logical path to its original digest; equal payloads occupy one extent.
export class CommandInputs {
  #files = new Map();
  #extents = new Map();
  #blocks = [];
  #buffered = 0;
  #length = 0;
  #tail = Promise.resolve();
  #writer;
  #reader;
  #stamp;
  #closed = false;
  #closing;
  #sealed = false;

  constructor(parent) {
    this.path = path.join(parent, 'command-inputs.bin');
  }

  has(file) {
    return this.#files.has(file);
  }

  async put(file, data, digest) {
    if (this.#closed || this.#sealed || this.#files.has(file)) throw mismatch();
    let extent = this.#extents.get(digest);
    if (!extent) {
      extent = { offset: this.#length, size: data.length, digest };
      this.#extents.set(digest, extent);
      this.#length += data.length;
      this.#buffered += data.length;
      this.#blocks.push(data);
    }
    this.#files.set(file, extent);
    if (this.#buffered >= pageSize || this.#blocks.length >= 128) await this.#flush();
  }

  #flush() {
    if (!this.#blocks.length) return this.#tail;
    const start = this.#length - this.#buffered,
      buffer = Buffer.concat(this.#blocks, this.#buffered);
    this.#blocks = [];
    this.#buffered = 0;
    this.#writer ??= open(this.path, 'wx', 0o600);
    this.#tail = this.#tail.then(async () => {
      const writer = await this.#writer;
      for (let done = 0; done < buffer.length;) {
        const { bytesWritten } = await writer.write(buffer, done, buffer.length - done, start + done);
        if (!bytesWritten) throw mismatch();
        done += bytesWritten;
      }
    });
    return this.#tail;
  }

  async seal() {
    if (this.#sealed || this.#closed) throw mismatch();
    this.#sealed = true;
    await this.#flush();
    if (!this.#writer) return;
    const writer = await this.#writer;
    const expected = await writer.stat({ bigint: true });
    await writer.close();
    this.#writer = null;
    this.#reader = await open(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const sealed = await this.#reader.stat({ bigint: true });
    if (
      sealed.dev !== expected.dev ||
      sealed.ino !== expected.ino ||
      sealed.birthtimeNs !== expected.birthtimeNs
    )
      throw mismatch();
    this.#stamp = stamp(sealed);
    this.check();
  }

  check() {
    if (this.#closed || !this.#sealed) throw mismatch();
    if (!this.#reader && !this.#files.size) return;
    if (!this.#reader) throw mismatch();
    const info = fstatSync(this.#reader.fd, { bigint: true });
    const named = lstatSync(this.path, { bigint: true });
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      info.size !== BigInt(this.#length) ||
      stamp(info) !== this.#stamp ||
      stamp(named) !== this.#stamp ||
      path.relative(this.path, realpathSync.native(this.path))
    )
      throw mismatch();
  }

  #extent(file, meta) {
    const e = this.#files.get(file);
    if (
      this.#closed ||
      !e ||
      e.digest !== meta.hash ||
      e.size !== meta.size ||
      e.offset + e.size > this.#length
    )
      throw mismatch();
    return e;
  }

  source(file, meta) {
    this.check();
    const e = this.#extent(file, meta),
      bytes = Buffer.alloc(e.size);
    for (let done = 0; done < bytes.length;) {
      const count = readSync(this.#reader.fd, bytes, done, bytes.length - done, e.offset + done);
      if (!count) throw mismatch();
      done += count;
    }
    if (hash(bytes) !== e.digest) throw mismatch();
    this.check();
    if (bytes.includes(0) || !isUtf8(bytes)) return null;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  reader(signal) {
    this.check();
    let cached;
    const readPage = async (start, length) => {
      const page = Buffer.alloc(length);
      for (let done = 0; done < length;) {
        signal?.throwIfAborted();
        const { bytesRead } = await this.#reader.read(page, done, length - done, start + done);
        if (!bytesRead) throw mismatch();
        done += bytesRead;
      }
      return page;
    };
    return async (file, meta) => {
      signal?.throwIfAborted();
      const e = this.#extent(file, meta);
      // The returned buffer owns its backing memory. A single entry never
      // exposes adjacent packed bytes to a consumer of the archive iterator.
      const bytes = Buffer.alloc(e.size);
      if (e.size) {
        if (!cached || e.offset < cached.start || e.offset + e.size > cached.end) {
          const start = Math.floor(e.offset / pageSize) * pageSize;
          const length = Math.min(this.#length - start, Math.max(pageSize, e.offset - start + e.size));
          cached = { start, end: start + length, data: readPage(start, length) };
        }
        const { start, data } = cached;
        (await data).copy(bytes, 0, e.offset - start, e.offset - start + e.size);
      }
      if (hash(bytes) !== meta.hash) throw mismatch();
      return bytes;
    };
  }

  close() {
    this.#closed = true;
    return (this.#closing ??= this.#tail.finally(async () => {
      try {
        const writer = await this.#writer?.catch(() => undefined);
        await writer?.close();
      } finally {
        await this.#reader?.close();
        this.#blocks = [];
        this.#files.clear();
        this.#extents.clear();
      }
    }));
  }
}
