import { el, button } from '/dom.js';
function size(n) {
  return n >= 1048576
    ? (n / 1048576).toFixed(1) + ' MiB'
    : n >= 1024
      ? (n / 1024).toFixed(1) + ' KiB'
      : n + ' B';
}
export async function compatibleMediaUrl(file, meta, url, signal) {
  const params = new URL(url, location.origin).searchParams,
    body = { project: params.get('project'), file, hash: meta.hash };
  if (params.has('version')) body.version = Number(params.get('version'));
  const reply = await fetch('/studio-api/media-copy', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tracecode-studio': '1' },
    body: JSON.stringify(body),
    signal,
  });
  const data = await reply.json();
  if (!reply.ok) throw Error(data.error || 'The local decoder could not open this file.');
  return (
    '/studio-api/media-copy?' +
    new URLSearchParams({ project: body.project, id: data.id, hash: data.hash })
  );
}
export function mediaViewer(file, meta, url, caption) {
  const root = el('figure', 'media-viewer'),
    bar = el('figcaption', 'media-bar'),
    info = el('span'),
    tools = el('div', 'media-tools'),
    stage = el('div', 'media-stage'),
    status = el('p', 'media-status', 'Opening ' + meta.kind + '…');
  const name = file.split('/').at(-1),
    image = meta.kind === 'image',
    media = el(image ? 'img' : 'video');
  let address = url,
    compatible = false;
  const describe = (...facts) => {
    info.textContent = [
      caption,
      meta.format,
      size(meta.bytes),
      compatible ? (meta.decoder ?? 'Local') + ' preview' + (image ? ' · first frame' : '') : null,
      ...facts,
    ]
      .filter(Boolean)
      .join(' · ');
  };
  describe();
  status.setAttribute('role', 'status');
  bar.append(info, tools);
  stage.append(media);
  root.append(bar, stage, status);
  function imageStage(box, img) {
    let actual = false;
    const toggle = button(
      'Actual size',
      () => {
        actual = !actual;
        box.classList.toggle('actual-size', actual);
        toggle.textContent = actual ? 'Fit image' : 'Actual size';
        toggle.setAttribute('aria-pressed', String(actual));
      },
      'text-act',
    );
    toggle.setAttribute('aria-pressed', 'false');
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', name + ' image preview');
    box.tabIndex = 0;
    img.alt = caption ? caption + ' · ' + name : name;
    return toggle;
  }
  if (image) {
    const actual = imageStage(stage, media);
    actual.disabled = true;
    const expand = button(
      'Enlarge image',
      () => {
        const dialog = el('dialog', 'media-dialog'),
          head = el('header', 'media-bar'),
          label = el('strong', '', name),
          actions = el('div', 'media-tools'),
          box = el('div', 'media-stage'),
          copy = el('img');
        const close = button('Close image', () => dialog.close(), 'quiet');
        dialog.setAttribute('aria-label', name + ' enlarged');
        actions.append(imageStage(box, copy), close);
        head.append(label, actions);
        box.append(copy);
        dialog.append(head, box);
        root.append(dialog);
        copy.src = address;
        dialog.addEventListener(
          'close',
          () => {
            dialog.remove();
            expand.focus({ preventScroll: true });
          },
          { once: true },
        );
        dialog.showModal();
        close.focus();
      },
      'quiet',
    );
    expand.disabled = true;
    tools.append(actual, expand);
    media.addEventListener('load', () => {
      status.hidden = true;
      describe(media.naturalWidth + ' × ' + media.naturalHeight + ' px');
      actual.disabled = expand.disabled = false;
    });
  } else {
    media.controls = true;
    media.playsInline = true;
    media.preload = 'metadata';
    media.setAttribute('aria-label', name + ' video preview');
    const metadata = () => {
      const n = media.duration;
      describe(
        media.videoWidth ? media.videoWidth + ' × ' + media.videoHeight + ' px' : null,
        Number.isFinite(n)
          ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0')
          : null,
      );
    };
    media.addEventListener('loadedmetadata', () => {
      metadata();
      status.hidden = true;
    });
    media.addEventListener('durationchange', metadata);
  }
  media.addEventListener('error', async () => {
    if (meta.fallback && !compatible && root.isConnected) {
      compatible = true;
      status.hidden = false;
      status.textContent = 'Preparing a compatible preview…';
      try {
        address = await compatibleMediaUrl(file, meta, url);
        if (!root.isConnected) return;
        media.src = address;
        return;
      } catch (e) {
        if (!root.isConnected) return;
        status.textContent = e.message;
        stage.hidden = tools.hidden = true;
        return;
      }
    }
    stage.hidden = true;
    tools.hidden = true;
    status.hidden = false;
    status.textContent = image
      ? 'This image could not be decoded. The file may be damaged or use an unsupported image format.'
      : 'The media engine could not play this video. Its codec may be unavailable or the captured file may be damaged.';
  });
  media.src = url;
  return root;
}
