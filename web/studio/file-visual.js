import { compatibleMediaUrl } from './media-viewer.js';
// The only bytes exported here come from the selected snapshot's local media reader.
function waitFor(node, type, signal, action) {
  return new Promise((resolve, reject) => {
    const done = (e) => {
      clearTimeout(timer);
      node.removeEventListener(type, done);
      node.removeEventListener('error', done);
      signal.removeEventListener('abort', done);
      if (e?.type === type) resolve();
      else reject(Error('The media preview could not be read.'));
    };
    const timer = setTimeout(done, 6500);
    node.addEventListener(type, done);
    node.addEventListener('error', done);
    signal.addEventListener('abort', done, { once: true });
    try {
      signal.throwIfAborted();
      action();
    } catch {
      done();
    }
  });
}
export async function fileVisual(url, media, signal) {
  const video = media.kind === 'video',
    node = document.createElement(video ? 'video' : 'img'),
    canvas = document.createElement('canvas');
  if (video) {
    node.muted = true;
    node.playsInline = true;
    node.preload = 'auto';
  }
  try {
    await waitFor(node, video ? 'loadeddata' : 'load', signal, () => {
      node.src = url;
    });
    const w = video ? node.videoWidth : node.naturalWidth,
      h = video ? node.videoHeight : node.naturalHeight;
    if (!w || !h) throw Error('The image dimensions are unavailable.');
    const samples =
        video && Number.isFinite(node.duration) && node.duration > 0.2 ? [0.1, 0.5, 0.9] : [0],
      n = samples.length;
    const scale = Math.min(1, 1280 / (w * n), 1000 / h),
      width = Math.max(1, Math.floor(w * scale)),
      height = Math.max(1, Math.floor(h * scale));
    canvas.width = width * n;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    for (const [i, t] of samples.entries()) {
      if (t && Math.abs(node.currentTime - node.duration * t) > 0.015)
        await waitFor(node, 'seeked', signal, () => {
          node.currentTime = node.duration * t;
        });
      signal.throwIfAborted();
      ctx.drawImage(node, width * i, 0, width, height);
    }
    let frame = canvas;
    for (;;) {
      const data = frame.toDataURL('image/png').split(',')[1];
      if (data && data.length <= 262144) return data;
      if (Math.max(frame.width, frame.height) <= 128)
        throw Error('The image preview exceeded the attachment limit.');
      const small = document.createElement('canvas');
      small.width = Math.max(1, Math.floor(frame.width * 0.72));
      small.height = Math.max(1, Math.floor(frame.height * 0.72));
      small.getContext('2d').drawImage(frame, 0, 0, small.width, small.height);
      frame.width = frame.height = 1;
      frame = small;
    }
  } finally {
    if (video) node.pause();
    node.removeAttribute('src');
    if (video) node.load();
    canvas.width = canvas.height = 1;
  }
}

export function mediaUrl(project, file, hash) {
  return '/studio-api/media?' + new URLSearchParams({ project, file, hash });
}
export async function fileAttachment({ project, file, src, previous, register, signal }) {
  const hash = src.hash ?? src.media?.hash,
    selection = { kind: 'file', file, captureHash: hash };
  if (previous?.captureHash === hash && previous.line && !src.media) {
    selection.line = previous.line;
    if (previous.column) selection.column = previous.column;
  }
  if (src.referenceOnly) selection.referenceOnly = true;
  if (!src.media) return { selection };
  if (previous?.captureHash === hash && previous.visualId) {
    const existing = await register({ file, hash, id: previous.visualId });
    if (existing.available) return { selection: { ...selection, visualId: previous.visualId } };
  }
  let data;
  try {
    const url = mediaUrl(project, file, hash);
    try {
      data = await fileVisual(url, src.media, signal);
    } catch (e) {
      signal.throwIfAborted();
      if (!src.media.fallback) throw e;
      data = await fileVisual(
        await compatibleMediaUrl(file, src.media, url, signal),
        src.media,
        signal,
      );
    }
  } catch (e) {
    signal.throwIfAborted();
    return { selection, issue: e.message };
  }
  signal.throwIfAborted();
  const saved = await register({ file, hash, data });
  selection.visualId = saved.id;
  return { selection };
}
