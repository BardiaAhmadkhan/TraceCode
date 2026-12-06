import { crc32, inflateSync } from 'node:zlib';

// References are re-encoded by the desktop canvas. Accept its bounded, non-interlaced RGB/RGBA PNGs.
export function referenceImage(input) {
  const invalid = () => new Error('Choose a valid PNG, JPEG or WebP reference and attach it again.');
  if (typeof input !== 'string' || input.length > 1398104 || !/^[A-Za-z0-9+/]+=*$/.test(input))
    throw invalid();
  const bytes = Buffer.from(input, 'base64');
  if (
    bytes.length < 45 ||
    bytes.length > 1048576 ||
    bytes.toString('base64') !== input ||
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    bytes.readUInt32BE(8) !== 13
  )
    throw invalid();
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20),
    color = bytes[25];
  if (
    !width ||
    !height ||
    width > 1440 ||
    height > 1440 ||
    bytes[24] !== 8 ||
    ![2, 6].includes(color) ||
    bytes[26] ||
    bytes[27] ||
    bytes[28]
  )
    throw invalid();
  const chunks = [];
  let ended = false;
  for (let i = 8; i < bytes.length;) {
    if (i + 12 > bytes.length) throw invalid();
    const size = bytes.readUInt32BE(i),
      end = i + size + 12;
    if (end > bytes.length || crc32(bytes.subarray(i + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      throw invalid();
    const type = bytes.toString('ascii', i + 4, i + 8);
    if (type === 'IDAT') chunks.push(bytes.subarray(i + 8, end - 4));
    if (type === 'IEND') {
      if (size || end !== bytes.length) throw invalid();
      ended = true;
    }
    if (type === 'IHDR' && i !== 8) throw invalid();
    i = end;
  }
  if (!ended || !chunks.length) throw invalid();
  const stride = 1 + width * (color === 2 ? 3 : 4),
    expected = stride * height;
  let pixels;
  try {
    pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: expected });
  } catch {
    throw invalid();
  }
  if (pixels.length !== expected) throw invalid();
  for (let i = 0; i < expected; i += stride) if (pixels[i] > 4) throw invalid();
  return { width, height, bytes: bytes.length };
}
