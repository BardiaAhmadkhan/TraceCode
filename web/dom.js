export function shortcut(key) {
  return /mac/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? '')
    ? '⌘' + key
    : 'Ctrl+' + key;
}
export function el(tag, css, text) {
  const node = document.createElement(tag);
  if (css) node.className = css;
  if (text != null) node.textContent = text;
  return node;
}
export function markedLine(text, marks = []) {
  const code = el('code');
  let offset = 0;
  for (const [a, b, type] of marks) {
    code.append(text.slice(offset, a), el('span', 'tok-' + type, text.slice(a, b)));
    offset = b;
  }
  code.append(text.slice(offset) || (!text ? ' ' : ''));
  return code;
}
export function button(text, handler, css = 'quiet') {
  const node = el('button', css, text);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}
const strokes = {
  image: 'M1.5 2.5h13v11h-13zM2 11l4.2-4 3.1 3 1.8-1.7 3.2 2.7M10.8 5.3h.1',
  database:
    'M2 4c0-1.3 2.7-2.4 6-2.4s6 1.1 6 2.4-2.7 2.4-6 2.4S2 5.3 2 4zm0 0v7.9c0 1.3 2.7 2.4 6 2.4s6-1.1 6-2.4V4M2 8c0 1.3 2.7 2.4 6 2.4s6-1.1 6-2.4',
  game: 'M5 4.5h6c1.5 0 2.4 1 2.8 2.5l.8 4.3c.3 1.7-1.1 2.4-2.4 1.2L10 10.7H6l-2.2 1.8c-1.4 1.1-2.7.5-2.4-1.2L2.2 7c.3-1.5 1.3-2.5 2.8-2.5zM4.2 7.6h3m-1.5-1.5v3M10.4 7.1h.2m1.3 1.6h.2',
  folder: 'M1.5 4h5l1.6 1.7h6.4v7H1.5zM1.5 5V3h5l1.5 1.4h5',
  search: 'M11.3 7a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0zm-.9 3.5 3.6 3.6',
  preview: 'M2 3h12v10H2zM2 6h12',
  desk: 'M2 3h12v10H2zM5 6l2 2-2 2m4 0h2',
  terminal: 'm2.5 4 4 4-4 4m5.5 0h5.5',
  layers: 'm8 2 6.2 3.2L8 8.4 1.8 5.2zM2 8.3l6 3.1 6-3.1M2 11.3l6 3.1 6-3.1',
  route: 'M2 4h6a3 3 0 0 1 0 6H6m0-2-2 2 2 2m4-8 2 2 2-2',
  close: 'm3.5 3.5 9 9m0-9-9 9',
  sliders: 'M2 4h3m3 0h6M2 8h7m3 0h2M2 12h2m3 0h7M6 2.5v3M10.5 6.5v3M5.5 10.5v3',
  trace: 'M2 5h4l4 6h4M2 12h4l3-4',
  archive: 'M2 3h12v3H2zM3 6v7h10V6M6 9h4',
  wrap: 'M2 4h12M2 8h8a2 2 0 010 4H6m2-2-2 2 2 2',
  wave: 'M1 9h3V5h3v7h3V3h3v6h2',
  tree: 'M4 2v10m0-7h5m-5 6h5 M10 4h3v3h-3z M10 10h3v3h-3z',
  map: 'M2 6h4v4H2zM10 2h4v4h-4zM10 10h4v4h-4zM6 8h2V4h2M8 8v4h2',
  impact: 'M2 8h4l4-5h4M6 8l4 5h4M10 8h4',
  compare: 'M3 3v9m0-1 2 2 2-2m6 2V4m0 1-2-2-2 2',
  braces:
    'M6 2H5c-1 0-1 1-1 2v2c0 1-1 2-2 2 1 0 2 1 2 2v2c0 1 0 2 1 2h1m4-12h1c1 0 1 1 1 2v2c0 1 1 2 2 2-1 0-2 1-2 2v2c0 1 0 2-1 2h-1',
  file: 'M4 2h5l3 3v9H4zM9 2v4h3',
  copy: 'M6 5h7v9H6zM3 11H2V2h8v1',
  refresh: 'M13 7a5.4 5.4 0 1 0-1.1 4.3M13 3v4H9',
  chevron: 'm5 6 3 3 3-3',
  next: 'M3 8h10m-4-4 4 4-4 4',
  up: 'M8 13V3m-4 4 4-4 4 4',
  check: 'm3 8 3 3 7-7',
  pin: 'M8 3v10M3 8h10',
  download: 'M8 2v8m-3-3 3 3 3-3M3 11v3h10v-3',
  location: 'm5 5-3 3 3 3m6-6 3 3-3 3M9 3 7 13',
};
const selectedShapes = {
  database:
    'M2 4c0-1.6 2.7-2.7 6-2.7s6 1.1 6 2.7v7.9c0 1.7-2.7 2.8-6 2.8s-6-1.1-6-2.8z M3.6 4c0 .6 1.6 1.3 4.4 1.3s4.4-.7 4.4-1.3S10.8 2.8 8 2.8 3.6 3.4 3.6 4z M3.5 7.1v1.2c1.7 1.4 7.3 1.4 9 0V7.1c-2.2 1.2-6.8 1.2-9 0z',
  game: 'M5 3.8h6c1.8 0 3 1.2 3.4 3l.9 4.3c.5 2.5-1.4 3.4-3.3 1.9L9.8 11H6.2L4 13c-1.9 1.5-3.8.6-3.3-1.9l.9-4.3c.4-1.8 1.6-3 3.4-3z M3.5 7v1.2H5v1.6h1.2V8.2h1.6V7H6.2V5.5H5V7z M9.7 6.3v1.4h1.4V6.3z M11.6 8v1.4H13V8z',
  terminal: 'M1.4 3h13.2v10H1.4z M3.1 5.7l2.3 2.4-2.2 2.3.9 1 3.3-3.3-3.3-3.4z M8 9.8v1.3h4V9.8z',
  preview: 'M1.5 2.5h13v11h-13z M3.2 6.1v5.6h9.6V6.1z',
  file: 'M3 1.2h6.5l3.2 3.3v10.2H3z M8.7 2.7v3.6h3.5z M5.2 8v1.2h5.3V8z M5.2 10.5v1.2h4v-1.2z',
  desk: 'M1 2.2h14v11.6H1z M3.3 5.4l2.3 2.5-2.3 2.4 1 1 3.4-3.4-3.4-3.5z M8.5 10v1.3h3.6V10z',
  compare:
    'M2.3 2.2h2v8.3l1.6-1.7 1.3 1.3-3.9 3.9-3.2-3.9 1.3-1.2.9 1.4z M10.6 13.8V5.5L9 7.2 7.7 5.9 11.6 2l3.8 3.9-1.3 1.2-1.5-1.6v8.3z',
  layers:
    'M8 .9l7 3.7-7 3.7-7-3.7z M1.2 7.3 8 10.8l6.8-3.5v2.1L8 13l-6.8-3.6z M1.2 11.2 8 14.6l6.8-3.4v1.4L8 16l-6.8-3.4z',
};
export function glyph(name, selected = false) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 16 16',
    width: 16,
    height: 16,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.5,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'glyph',
  }))
    svg.setAttribute(key, String(value));
  const path = document.createElementNS(svg.namespaceURI, 'path');
  if (selected && selectedShapes[name]) {
    svg.classList.add('current-view-icon');
    path.setAttribute('d', selectedShapes[name]);
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('stroke', 'none');
  } else path.setAttribute('d', strokes[name]);
  svg.append(path);
  return svg;
}
export function card(title, subtitle) {
  const node = el('section', 'card'),
    head = el('div', 'card-head'),
    body = el('div', 'card-content');
  head.append(el('h2', '', title));
  if (subtitle) head.append(el('span', 'fine', subtitle));
  node.append(head, body);
  return { node, head, body };
}
export function table(headers, rows) {
  const wrap = el('div', 'table-scroll'),
    grid = el('table'),
    head = grid.createTHead().insertRow();
  for (const title of headers) {
    const cell = el('th', '', title);
    cell.scope = 'col';
    head.append(cell);
  }
  const body = grid.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    for (const value of row) {
      const cell = line.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = String(value);
    }
  }
  wrap.append(grid);
  return wrap;
}
export function empty(title, description) {
  const node = el('div', 'empty');
  node.append(el('h2', '', title), el('p', '', description));
  return node;
}
export async function api(name, args = {}) {
  const url = new URL('/api/query/' + name, location.origin);
  for (const [key, value] of Object.entries(args))
    if (value != null) url.searchParams.set(key, String(value));
  const response = await fetch(url);
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error ?? 'Query failed.');
    error.status = response.status;
    throw error;
  }
  return result;
}
export function ms(value) {
  if (value >= 1000) return Number((value / 1000).toFixed(2)) + ' s';
  if (value >= 1) return Number(value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0)) + ' ms';
  if (value >= 0.001) return Number((value * 1000).toFixed(value < 0.01 ? 1 : 0)) + ' µs';
  return Math.round(value * 1e6) + ' ns';
}
export function clock(ns) {
  return new Date(Number(BigInt(ns) / 1000000n)).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
export const verification = {
  'runtime-hash': 'Runtime digest matches',
  'map-content': 'Matches source map content',
  'workspace-at-ingest': 'Checkout at capture',
  'changed-since-capture': 'File changed since capture',
  'hash-mismatch': 'Build and checkout differ',
  unavailable: 'Source unavailable',
  unmapped: 'Original position unavailable',
  'file-only': 'File-level attribution',
  'invalid-position': 'Position outside source',
  unattributed: 'No source attribution',
};
let noticeTimer;
export function notify(message) {
  const area = document.querySelector('#notice');
  clearTimeout(noticeTimer);
  area.textContent = message;
  noticeTimer = setTimeout(() => {
    area.textContent = '';
  }, 3000);
}
export async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    notify('Copied to clipboard');
  } catch {
    notify('Clipboard unavailable in this browser.');
  }
}
export function traceLink(id, label) {
  const link = el('a', '', label);
  link.href = '#trace=' + id;
  return link;
}

export function featureTitle(key) {
  return (
    key
      .split(/[._/]+/)
      .filter(Boolean)
      .map((s) => s[0].toUpperCase() + s.slice(1))
      .join(' / ') || key
  );
}
