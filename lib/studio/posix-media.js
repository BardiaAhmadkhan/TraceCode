import path from 'node:path';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { command } from './process.js';
const types = {
  'image/png': 'png_pipe',
  'image/apng': 'apng',
  'image/jpeg': 'jpeg_pipe',
  'image/gif': 'gif',
  'image/tiff': 'tiff_pipe',
  'image/webp': 'webp_pipe',
  'image/bmp': 'bmp_pipe',
  'image/x-icon': 'ico',
  'image/jxl': 'jpegxl_pipe',
  'image/heic': 'mov',
  'image/heif': 'mov',
  'image/avif': 'mov',
  'video/mp4': 'mov',
  'video/quicktime': 'mov',
  'video/3gpp': 'mov',
  'video/3gpp2': 'mov',
  'video/x-msvideo': 'avi',
  'video/webm': 'matroska',
  'video/x-matroska': 'matroska',
  'video/ogg': 'ogg',
  'video/mpeg': 'mpeg',
  'video/mp2t': 'mpegts',
  'video/x-ms-wmv': 'asf',
};
function dimensions(w, h) {
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 1 || h < 1 || w * h > 32000000)
    throw Error('Unsupported media dimensions.');
}
export async function convertPosixMedia(meta, file, output, signal, limit) {
  const image = meta.kind === 'image',
    format = types[meta.mime],
    cwd = path.dirname(output);
  if (!format) throw Error('Unsupported container.');
  const local = new AbortController(),
    options = {
      cwd,
      signal: AbortSignal.any([local.signal, signal]),
      timeout: image ? 20000 : 150000,
      maxBytes: 16384,
    };
  const timer = setInterval(() => {
    void stat(output).then(
      (s) => {
        if (s.size > limit) local.abort();
      },
      () => {},
    );
  }, 250);
  timer.unref();
  try {
    const dir = ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'].find(
      (d) => existsSync(path.join(d, 'ffmpeg')) && existsSync(path.join(d, 'ffprobe')),
    );
    if (dir) {
      const input = [
        '-v',
        'error',
        '-max_alloc',
        '134217728',
        '-protocol_whitelist',
        'file,pipe',
        '-f',
        format,
        ...(format === 'mov' ? ['-enable_drefs', '0'] : []),
      ];
      const probe = await command(
        path.join(dir, 'ffprobe'),
        [
          ...input,
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height',
          '-of',
          'json',
          file,
        ],
        { ...options, timeout: 10000 },
      );
      const [track] = JSON.parse(probe).streams ?? [];
      dimensions(track?.width, track?.height);
      const encode = image
        ? ['-frames:v', '1', '-c:v', 'png']
        : [
            '-map',
            '0:a:0?',
            '-vf',
            'scale=w=min(1280\\,iw):h=min(1280\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
          ];
      await command(
        path.join(dir, 'ffmpeg'),
        [
          '-nostdin',
          ...input,
          '-threads',
          '2',
          '-i',
          file,
          '-map',
          '0:v:0',
          '-sn',
          '-dn',
          '-map_metadata',
          '-1',
          ...encode,
          '-threads',
          '2',
          '-n',
          output,
        ],
        options,
      );
    } else if (process.platform === 'darwin' && image) {
      const data = (
        await command('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file], options)
      ).toString();
      dimensions(
        Number(/pixelWidth:\s*(\d+)/.exec(data)?.[1]),
        Number(/pixelHeight:\s*(\d+)/.exec(data)?.[1]),
      );
      await command('/usr/bin/sips', ['-s', 'format', 'png', file, '--out', output], options);
    } else if (process.platform === 'darwin') {
      await command(
        '/usr/bin/avconvert',
        ['--source', file, '--preset', 'Preset1280x720', '--output', output],
        options,
      );
    } else throw Error('Install FFmpeg to decode this format.');
  } finally {
    clearInterval(timer);
  }
}
