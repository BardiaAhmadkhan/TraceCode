import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat, open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { command } from './process.js';
import { convertPosixMedia } from './posix-media.js';
import { InputError } from '../otlp.js';
import { serveMedia } from './source-media.js';

const helper = fileURLToPath(new URL('./windows/preview-media.ps1', import.meta.url));
const maxBytes = 128 * 1024 * 1024;
async function recognizedContainer(file, mime) {
  const fd = await open(file, 'r'),
    prefix = Buffer.alloc(256);
  let n;
  try {
    n = (await fd.read(prefix, 0, prefix.length, 0)).bytesRead;
  } finally {
    await fd.close();
  }
  const b = prefix.subarray(0, n),
    at = (s, offset = 0) => b.toString('latin1', offset, offset + s.length) === s;
  if (['image/png', 'image/apng'].includes(mime)) return at('\x89PNG\r\n\x1a\n');
  if (mime === 'image/jpeg') return at('\xff\xd8\xff');
  if (mime === 'image/gif') return at('GIF87a') || at('GIF89a');
  if (mime === 'image/tiff') return at('II*\0') || at('MM\0*') || at('II+\0') || at('MM\0+');
  if (mime === 'image/webp' || mime === 'video/x-msvideo')
    return at('RIFF') && at(mime === 'image/webp' ? 'WEBP' : 'AVI ', 8);
  if (mime === 'image/bmp') return at('BM');
  if (mime === 'image/x-icon') return at('\0\0\x01\0');
  if (mime === 'image/jxl') return at('\xff\x0a') || at('JXL ', 4);
  if (
    [
      'image/heic',
      'image/heif',
      'image/avif',
      'video/mp4',
      'video/quicktime',
      'video/3gpp',
      'video/3gpp2',
    ].includes(mime)
  )
    return ['ftyp', 'moov', 'mdat', 'wide', 'free'].some((box) => at(box, 4));
  if (mime === 'video/webm' || mime === 'video/x-matroska') return at('\x1aE\xdf\xa3');
  if (mime === 'video/ogg') return at('OggS');
  if (mime === 'video/mpeg') return at('\0\0\x01');
  if (mime === 'video/mp2t') return b[0] === 0x47 || b[4] === 0x47;
  return (
    mime === 'video/x-ms-wmv' && at('\x30\x26\xb2\x75\x8e\x66\xcf\x11\xa6\xd9\x00\xaa\x00\x62\xce\x6c')
  );
}
// Own derived files only inside the snapshot's temporary lease. Originals and saved versions stay immutable.
export class MediaCopies {
  constructor(parent) {
    this.parent = parent;
    this.pending = new Map();
    this.ready = new Map();
    this.queue = Promise.resolve();
    this.abort = new AbortController();
  }
  prepare(meta, input) {
    if (!meta?.fallback) throw new InputError('A local decoder is unavailable for this format.', 415);
    const key = meta.hash + '/' + meta.format;
    for (const item of this.ready.values())
      if (item.key === key) {
        item.used = Date.now();
        return item.value;
      }
    if (this.pending.has(key)) return this.pending.get(key);
    if (this.pending.size >= 8)
      throw new InputError('Other media previews are being prepared. Try again shortly.', 429);
    const job = this.queue.then(async () => {
      const signal = this.abort.signal;
      signal.throwIfAborted();
      const dir = await mkdtemp(path.join(this.parent, 'media-preview-'));
      try {
        const image = meta.kind === 'image',
          output = path.join(dir, image ? 'preview.png' : 'preview.mp4');
        let file = input.path;
        if (!file) {
          file = path.join(dir, 'source.' + meta.format.toLowerCase());
          const digest = createHash('sha256');
          const source = input.stream();
          async function* checked() {
            for await (const chunk of source) {
              digest.update(chunk);
              yield chunk;
            }
          }
          await pipeline(checked(), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
          if (digest.digest('hex') !== meta.hash)
            throw Error('The stored media failed its integrity check.');
        }
        if (!(await recognizedContainer(file, meta.mime))) throw Error('Unrecognized media container.');
        if (process.platform !== 'win32') await convertPosixMedia(meta, file, output, signal, maxBytes);
        else {
          const powershell = path.join(
            process.env.SystemRoot,
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          );
          await command(
            powershell,
            [
              '-NoProfile',
              '-NonInteractive',
              '-STA',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              helper,
              '-Kind',
              meta.kind,
              '-InputFile',
              file,
              '-OutputFile',
              output,
            ],
            { cwd: dir, signal, timeout: image ? 20000 : 150000, maxBytes: 8192 },
          );
        }
        if (!input.path) await rm(file, { force: true });
        const bytes = (await stat(output)).size;
        if (!bytes || bytes > maxBytes)
          throw Error('The compatible media exceeds the preview size limit.');
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(output)) digest.update(chunk);
        signal.throwIfAborted();
        const id = randomBytes(16).toString('hex'),
          value = {
            id,
            kind: meta.kind,
            format: image ? 'PNG' : 'MP4',
            mime: image ? 'image/png' : 'video/mp4',
            bytes,
            hash: digest.digest('hex'),
          };
        const entries = [...this.ready.values()].sort((a, b) => a.used - b.used);
        let total = entries.reduce((n, i) => n + i.value.bytes, 0) + bytes;
        for (const entry of entries) {
          if (this.ready.size < 8 && total <= 2 * maxBytes) break;
          if (entry.readers) continue;
          this.ready.delete(entry.value.id);
          total -= entry.value.bytes;
          await rm(entry.dir, { recursive: true, force: true, maxRetries: 3 });
        }
        this.ready.set(id, { key, dir, file: output, value, used: Date.now(), readers: 0 });
        return value;
      } catch (e) {
        await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
        if (signal.aborted) throw Error('The project closed while preparing its media.');
        throw new InputError(
          (meta.decoder ?? 'The local decoder') +
            ' could not prepare this captured ' +
            meta.kind +
            '. Its codec may be unavailable or the file may be damaged.',
          415,
        );
      }
    });
    this.queue = job.catch(() => {});
    this.pending.set(key, job);
    return job.finally(() => this.pending.delete(key));
  }
  async serve(id, hash, req, res) {
    const entry = this.ready.get(id);
    if (!entry || entry.value.hash !== hash)
      throw new InputError('The prepared preview expired. Reopen the file.', 404);
    entry.used = Date.now();
    entry.readers++;
    try {
      return await serveMedia(req, res, entry.value, (start, end) =>
        createReadStream(entry.file, { start, end }),
      );
    } finally {
      entry.readers--;
    }
  }
  async close() {
    this.abort.abort();
    await this.queue;
    this.ready.clear();
  }
}
