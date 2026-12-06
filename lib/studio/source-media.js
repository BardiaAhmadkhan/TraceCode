import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { InputError } from '../otlp.js';

// Model loaders can request ranges of their buffers and textures.
export const modelTypes = new Map(
  Object.entries({
    '.gltf': 'model/gltf+json',
    '.glb': 'model/gltf-binary',
    '.bin': 'application/octet-stream',
    '.ktx2': 'image/ktx2',
    '.drc': 'application/octet-stream',
    '.basis': 'application/octet-stream',
    '.glsl': 'text/plain',
    '.vert': 'text/plain',
    '.frag': 'text/plain',
    '.wgsl': 'text/plain',
  }),
);
const formats = new Map(
  Object.entries({
    png: 'image/png',
    apng: 'image/apng',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    jfif: 'image/jpeg',
    jpe: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    heic: 'image/heic',
    heif: 'image/heif',
    jxl: 'image/jxl',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    webm: 'video/webm',
    ogv: 'video/ogg',
    ogg: 'video/ogg',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    mpeg: 'video/mpeg',
    mpg: 'video/mpeg',
    '3gp': 'video/3gpp',
    '3g2': 'video/3gpp2',
    m2ts: 'video/mp2t',
    wmv: 'video/x-ms-wmv',
  }),
);
export function sourceMedia(file, meta) {
  if (!meta || typeof file !== 'string') return null;
  const format = path.extname(file).slice(1).toLowerCase(),
    mime = formats.get(format);
  return mime
    ? {
        kind: mime.split('/')[0],
        mime,
        format: format.toUpperCase(),
        bytes: meta.size,
        hash: meta.hash,
        fallback: ['win32', 'darwin', 'linux'].includes(process.platform) && mime !== 'image/svg+xml',
        decoder:
          process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'FFmpeg',
      }
    : null;
}
export function mediaRange(range, size) {
  if (!range || !/^bytes=/i.test(range) || range.includes(',')) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!m || (!m[1] && !m[2]) || !size || range.length > 128) return false;
  const length = BigInt(size);
  if (!m[1]) {
    const suffix = BigInt(m[2]);
    return suffix ? { first: suffix >= length ? 0 : Number(length - suffix), last: size - 1 } : false;
  }
  const first = BigInt(m[1]),
    end = m[2] ? BigInt(m[2]) : length - 1n;
  if (first >= length || end < first) return false;
  return { first: Number(first), last: end >= length ? size - 1 : Number(end) };
}
export async function serveMedia(req, res, meta, stream, subresourceOnly = true) {
  if (!meta) throw new InputError('This captured media is unavailable.', 404);
  // Preview media is a subresource. In particular, project SVGs never become documents on the Studio origin.
  if (
    subresourceOnly &&
    [
      'document',
      'frame',
      'iframe',
      'object',
      'embed',
      'script',
      'style',
      'worker',
      'sharedworker',
      'serviceworker',
    ].includes(req.headers['sec-fetch-dest'])
  )
    throw new InputError('Open this item in the media viewer.', 403);
  const tag = '"' + meta.hash + '"';
  res.setHeader(
    'content-security-policy',
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader('cross-origin-resource-policy', 'same-origin');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-type', meta.mime);
  res.setHeader('accept-ranges', 'bytes');
  res.setHeader('etag', tag);
  if (req.headers['if-none-match'] === tag) {
    res.writeHead(304);
    res.end();
    return true;
  }
  const range =
    !req.headers['if-range'] || req.headers['if-range'] === tag
      ? mediaRange(req.headers.range, meta.bytes)
      : null;
  if (range === false) {
    res.writeHead(416, { 'content-range': 'bytes */' + meta.bytes, 'content-length': '0' });
    res.end();
    return true;
  }
  const first = range?.first ?? 0,
    last = range?.last ?? meta.bytes - 1,
    length = last - first + 1;
  if (range) res.setHeader('content-range', 'bytes ' + first + '-' + last + '/' + meta.bytes);
  res.setHeader('content-length', length);
  res.writeHead(range ? 206 : 200);
  if (req.method === 'HEAD' || !length) {
    res.end();
    return true;
  }
  try {
    await pipeline(Readable.from(stream(first, last)), res);
  } catch (e) {
    if (!res.destroyed) throw e;
  }
  return true;
}
