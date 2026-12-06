const ns = 'http://www.w3.org/2000/svg';
function shape(tag, attrs = {}, text) {
  const el = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}

function ranks(map) {
  const incoming = new Map(map.nodes.map((n) => [n.id, 0])),
    next = new Map(map.nodes.map((n) => [n.id, []]));
  for (const e of map.edges)
    if (e.from !== e.to) {
      next.get(e.from).push(e.to);
      incoming.set(e.to, incoming.get(e.to) + 1);
    }
  const levels = new Map(),
    ready = map.nodes.filter((n) => !incoming.get(n.id)).map((n) => n.id);
  for (const id of ready) levels.set(id, 0);
  for (let i = 0; i < ready.length; i++)
    for (const child of next.get(ready[i])) {
      levels.set(child, Math.max(levels.get(child) ?? 0, levels.get(ready[i]) + 1));
      incoming.set(child, incoming.get(child) - 1);
      if (!incoming.get(child)) ready.push(child);
    }
  const columns = new Map();
  for (const n of map.nodes) {
    const level = levels.get(n.id) ?? 0;
    if (!columns.has(level)) columns.set(level, []);
    columns.get(level).push(n);
  }
  return columns;
}

function plot(map, columns, vertical, ink) {
  const layout = vertical ? 'portrait' : 'landscape',
    maxRank = Math.max(0, ...columns.keys()),
    maxPeers = Math.max(1, ...[...columns.values()].map((c) => c.length));
  const boxWidth = 132,
    boxHeight = 49,
    dx = vertical ? 148 : 170,
    dy = vertical ? 85 : 75,
    pad = 18;
  const width = pad * 2 + boxWidth + (vertical ? maxPeers - 1 : maxRank) * dx;
  const height = pad * 2 + boxHeight + (vertical ? maxRank : maxPeers - 1) * dy;
  const svg = shape('svg', {
    class: layout + '-graph',
    viewBox: [0, 0, width, height].join(' '),
    role: 'img',
    'aria-label': 'Observed calls between services and instrumentation layers',
  });
  svg.style.width = '100%';
  svg.style.minWidth = Math.round(width * 0.82) + 'px';
  const markerId = 'route-arrow-' + layout,
    marker = shape('marker', {
      id: markerId,
      viewBox: '0 0 8 8',
      refX: 7,
      refY: 4,
      markerWidth: 5,
      markerHeight: 5,
      orient: 'auto',
    });
  marker.append(shape('path', { d: 'M0 0 8 4 0 8Z', fill: '#536071' }));
  const defs = shape('defs');
  defs.append(marker);
  svg.append(defs);
  const positions = new Map();
  for (const [level, nodes] of columns)
    nodes.forEach((n, index) => {
      const peer = index + (maxPeers - nodes.length) / 2;
      positions.set(n.id, {
        x: pad + (vertical ? peer : level) * dx,
        y: pad + (vertical ? level : peer) * dy,
      });
    });
  for (const edge of map.edges) {
    const a = positions.get(edge.from),
      b = positions.get(edge.to);
    const x1 = a.x + (vertical ? boxWidth / 2 : boxWidth),
      y1 = a.y + (vertical ? boxHeight : boxHeight / 2);
    const x2 = b.x + (vertical ? boxWidth / 2 : 0),
      y2 = b.y + (vertical ? 0 : boxHeight / 2);
    let d;
    if (edge.from === edge.to) d = 'M ' + (a.x + 87) + ' ' + a.y + ' c 14 -19 -58 -19 -44 0';
    else if (vertical)
      d =
        'M ' +
        x1 +
        ' ' +
        y1 +
        ' C ' +
        x1 +
        ' ' +
        (y1 + 21) +
        ' ' +
        x2 +
        ' ' +
        (y2 - 21) +
        ' ' +
        x2 +
        ' ' +
        y2;
    else
      d =
        'M ' +
        x1 +
        ' ' +
        y1 +
        ' C ' +
        (x1 + 23) +
        ' ' +
        y1 +
        ' ' +
        (x2 - 23) +
        ' ' +
        y2 +
        ' ' +
        x2 +
        ' ' +
        y2;
    const line = shape('path', { d, class: 'graph-line', 'marker-end': 'url(#' + markerId + ')' });
    if (edge.calls > 1) {
      line.setAttribute('stroke-width', '2.8');
    }
    line.append(shape('title', {}, edge.calls + ' observed calls'));
    svg.append(line);
  }
  for (const n of map.nodes) {
    const p = positions.get(n.id),
      g = shape('g');
    g.append(
      shape('title', {}, n.service + ' / ' + n.layer + ' · ' + n.spans + ' spans'),
      shape('rect', { x: p.x, y: p.y, width: boxWidth, height: boxHeight, rx: 1, class: 'graph-box' }),
      shape('path', {
        d: 'M ' + p.x + ' ' + p.y + ' h ' + boxWidth,
        stroke: ink(n.service),
        'stroke-width': 3.5,
      }),
      shape('text', { x: p.x + 9, y: p.y + 20, class: 'graph-label' }, n.layer),
      shape(
        'text',
        { x: p.x + 9, y: p.y + 36, class: 'graph-kind' },
        (n.service.length > 15 ? n.service.slice(0, 13) + '…' : n.service) + ' · ' + n.spans,
      ),
    );
    svg.append(g);
  }
  return svg;
}
export function diagram(map, ink) {
  const wrap = document.createElement('div');
  wrap.className = 'diagram';
  const columns = ranks(map);
  wrap.append(plot(map, columns, false, ink), plot(map, columns, true, ink));
  return wrap;
}
