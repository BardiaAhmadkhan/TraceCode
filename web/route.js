import { button, el, ms } from './dom.js';

const ns = 'http://www.w3.org/2000/svg';
export const inks = ['#284eb6', '#b04b2d', '#167865', '#7354a5', '#946312', '#356775'];
const svg = (tag, attrs = {}) => {
  const item = document.createElementNS(ns, tag);
  for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, String(value));
  return item;
};
export function servicePalette(services) {
  const ordered = [...new Set(services)],
    colors = new Map(ordered.map((name, i) => [name, inks[i % inks.length]]));
  return { services: ordered, ink: (name) => colors.get(name) };
}
export function routeLayout(trace) {
  if (trace.spans.length > 48 || trace.gaps.cycleMembers.length) return null;
  const byId = new Map(
    trace.spans.map((s) => [s.spanId, { span: s, children: [], depth: 0, level: 0 }]),
  );
  const roots = [];
  for (const node of byId.values()) {
    const parent = byId.get(node.span.parentId);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  let leaf = 0,
    maxDepth = 0;
  const nodes = [];
  function walk(node, depth) {
    node.depth = depth;
    node.order = nodes.length;
    nodes.push(node);
    maxDepth = Math.max(maxDepth, depth);
    for (const child of node.children) walk(child, depth + 1);
    node.level = node.children.length
      ? (node.children[0].level + node.children.at(-1).level) / 2
      : leaf++;
  }
  for (const node of roots) walk(node, 0);
  if (leaf > 12 || maxDepth > 14) return null;
  return { nodes, byId, leaf, maxDepth, ...servicePalette(trace.spans.map((s) => s.service)) };
}

function ancestry(layout, selected) {
  const chain = new Set();
  for (let n = layout.byId.get(selected); n; n = layout.byId.get(n.span.parentId))
    chain.add(n.span.spanId);
  return chain;
}

function curved(points, radius = 9) {
  let d = 'M ' + points[0].join(' ');
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i],
      a = points[i - 1],
      b = points[i + 1];
    const inLen = Math.hypot(a[0] - x, a[1] - y),
      outLen = Math.hypot(b[0] - x, b[1] - y);
    if (!inLen || !outLen) continue;
    const r = Math.min(radius, inLen / 2, outLen / 2);
    d +=
      ' L ' +
      (x + ((a[0] - x) * r) / inLen) +
      ' ' +
      (y + ((a[1] - y) * r) / inLen) +
      ' Q ' +
      x +
      ' ' +
      y +
      ' ' +
      (x + ((b[0] - x) * r) / outLen) +
      ' ' +
      (y + ((b[1] - y) * r) / outLen);
  }
  return d + ' L ' + points.at(-1).join(' ');
}

function mark(s, selected) {
  const circle = el(
    'span',
    'station-mark' +
      (selected ? ' chosen' : '') +
      (s.status === 'error' ? ' reported-error' : '') +
      (s.status === 'unset' ? ' unknown' : ''),
  );
  circle.setAttribute('aria-hidden', 'true');
  return circle;
}
function stationButton(node, active, ink, go, css) {
  const s = node.span,
    b = button('', () => go('execution', s.spanId), css);
  b.dataset.spanId = s.spanId;
  b.setAttribute('aria-pressed', String(s.spanId === active.spanId));
  b.setAttribute(
    'aria-label',
    s.name + ', ' + s.service + ', ' + s.layer + ', ' + s.status + ', ' + ms(s.durationMs),
  );
  b.style.setProperty('--line', ink(s.service));
  return b;
}

export function stationMap(layout, active, go) {
  const section = el('div', 'route-canvas'),
    chain = ancestry(layout, active.spanId);
  const landscape = el('div', 'landscape-route'),
    stage = el('div', 'route-paper');
  const width = Math.max(550, (layout.maxDepth + 1) * 166 + 24),
    height = Math.max(154, (layout.leaf - 1) * 76 + 110);
  stage.style.setProperty('--chart-height', height + 'px');
  stage.style.setProperty('--chart-min', Math.round(width * 0.86) + 'px');
  const drawing = svg('svg', {
    viewBox: '0 0 ' + width + ' ' + height,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const x = (n) => (layout.maxDepth ? 89 + (n.depth * (width - 178)) / layout.maxDepth : width / 2);
  const y = (n) => (layout.leaf === 1 ? height / 2 : 48 + n.level * 76);
  for (let depth = 0; depth <= layout.maxDepth; depth++) {
    const col = x({ depth });
    drawing.append(
      svg('path', {
        d: 'M ' + col + ' 5 v 5 M ' + col + ' ' + (height - 6) + ' v 4',
        fill: 'none',
        stroke: '#a0a7a1',
        'stroke-width': 1,
        'vector-effect': 'non-scaling-stroke',
      }),
    );
  }
  const addLine = (canvas, d, color, emphasis) =>
    canvas.append(
      svg('path', {
        d,
        fill: 'none',
        stroke: color,
        'stroke-width': emphasis ? 5.8 : 4.1,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'vector-effect': 'non-scaling-stroke',
        opacity: emphasis ? 1 : 0.76,
      }),
    );
  stage.append(drawing);
  const portrait = el('div', 'portrait-route'),
    mobileRow = 52,
    mobileWidth = Math.max(46, Math.ceil(29 + Math.min(layout.maxDepth * 8.8, 72)));
  portrait.style.setProperty('--rail', mobileWidth + 'px');
  const mobileLines = svg('svg', {
    viewBox: '0 0 ' + mobileWidth + ' ' + layout.nodes.length * mobileRow,
    'aria-hidden': 'true',
    preserveAspectRatio: 'none',
  });
  const indent = Math.min(8.8, 72 / Math.max(1, layout.maxDepth));
  const mx = (n) => 12 + n.depth * indent,
    my = (n) => n.order * mobileRow + mobileRow / 2;
  portrait.append(mobileLines);
  for (const n of layout.nodes) {
    const parent = layout.byId.get(n.span.parentId);
    if (!parent) continue;
    const ax = x(parent),
      ay = y(parent),
      bx = x(n),
      by = y(n);
    const breakAt = ax + (bx - ax) * 0.5,
      diagonal = Math.min(Math.abs(by - ay), (bx - ax) * 0.64);
    const path =
      ay === by
        ? 'M ' + ax + ' ' + ay + ' H ' + bx
        : curved([
            [ax, ay],
            [breakAt - diagonal / 2, ay],
            [breakAt + diagonal / 2, by],
            [bx, by],
          ]);
    addLine(drawing, path, layout.ink(n.span.service), chain.has(n.span.spanId));
    addLine(
      mobileLines,
      curved(
        [
          [mx(parent), my(parent)],
          [mx(parent), my(n) - 8],
          [mx(n), my(n)],
          [mx(n) + 1, my(n)],
        ],
        4,
      ),
      layout.ink(n.span.service),
      chain.has(n.span.spanId),
    );
  }
  const current = layout.byId.get(active.spanId);
  const clearBelow = !layout.nodes.some((n) => n.depth === current.depth && n.level > current.level);
  if (clearBelow && active.source) {
    drawing.append(
      svg('path', {
        d: 'M ' + x(current) + ' ' + (y(current) + 48) + ' V ' + (height - 6),
        stroke: '#7d8594',
        'stroke-width': 1,
        'stroke-dasharray': '2 5',
        fill: 'none',
        'vector-effect': 'non-scaling-stroke',
      }),
    );
    drawing.append(
      svg('path', {
        d: 'M ' + (x(current) - 4) + ' ' + (height - 9) + ' l4 5 4-5',
        fill: 'none',
        stroke: '#394e80',
        'stroke-width': 1.3,
        'vector-effect': 'non-scaling-stroke',
      }),
    );
  }
  for (const n of layout.nodes) {
    const s = n.span,
      chosen = s.spanId === active.spanId,
      b = stationButton(n, active, layout.ink, go, 'station');
    b.style.left = (x(n) / width) * 100 + '%';
    b.style.top = y(n) + 'px';
    const name = el('span', 'station-label', s.name);
    name.title = s.name;
    const seconds = el('span', 'station-time', ms(s.durationMs));
    if (chosen && s.source?.line) seconds.append(el('span', 'line-ref', 'L' + s.source.line));
    const parent = layout.byId.get(s.parentId);
    if (chosen || !parent || parent.span.service !== s.service)
      seconds.append(el('span', 'station-service', s.service));
    b.title = s.service + ' / ' + s.layer + ' · ' + s.status;
    b.append(name, mark(s, chosen), seconds);
    stage.append(b);
    const row = stationButton(n, active, layout.ink, go, 'mobile-station');
    const spot = mark(s, chosen);
    spot.style.left = mx(n) + 'px';
    const label = el('span', 'strip-label');
    label.append(el('strong', '', s.name), el('small', '', s.service + ' / ' + s.layer));
    row.append(spot, label, el('span', 'strip-time', ms(s.durationMs)));
    portrait.append(row);
  }
  const caption = el('div', 'route-caption');
  caption.append(el('span', '', 'Parent → child'));
  if (layout.nodes.some((n) => n.span.status === 'error')) {
    const key = el('span');
    key.append(el('b', '', '× '), 'Reported error');
    caption.append(key);
  }
  landscape.append(stage);
  section.append(landscape, portrait, caption);
  return section;
}

export function serviceKey(layout) {
  const legend = el('ul', 'service-key');
  legend.setAttribute('aria-label', 'Services on the route');
  for (const service of layout.services) {
    const item = el('li'),
      line = el('i');
    line.style.setProperty('--line', layout.ink(service));
    item.append(line, el('code', '', service));
    legend.append(item);
  }
  return legend;
}
