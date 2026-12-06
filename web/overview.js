import { button, copy, el, glyph, ms } from './dom.js';

function concurrency(spans, start, end) {
  const events = new Map();
  for (const span of spans) {
    const a = BigInt(span.start),
      b = BigInt(span.end);
    if (a === b) continue;
    events.set(a, (events.get(a) ?? 0) + 1);
    events.set(b, (events.get(b) ?? 0) - 1);
  }
  const times = [...events.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let count = 0,
    peak = 0;
  const steps = times.map((time) => {
    count += events.get(time);
    peak = Math.max(peak, count);
    return [time, count];
  });
  const figure = el('figure', 'chronogram'),
    ns = 'http://www.w3.org/2000/svg';
  const plot = document.createElementNS(ns, 'svg');
  plot.setAttribute('viewBox', '0 0 156 30');
  plot.setAttribute('aria-hidden', 'true');
  const width = Number(end - start) || 1;
  let line = 'M 1 28';
  for (const [time, n] of steps)
    line +=
      ' H ' + (1 + (154 * Number(time - start)) / width) + ' V ' + (28 - (25 * n) / Math.max(1, peak));
  const area = document.createElementNS(ns, 'path');
  area.setAttribute('d', line + ' H 155 V 28 Z');
  area.setAttribute('class', 'concurrent-area');
  plot.append(area);
  const stroke = document.createElementNS(ns, 'path');
  stroke.setAttribute('d', line + ' H 155');
  stroke.setAttribute('class', 'concurrent-line');
  plot.append(stroke);
  figure.append(
    plot,
    el('figcaption', '', 'Peak ' + peak + ' active ' + (peak === 1 ? 'span' : 'spans')),
  );
  return figure;
}

export function overview(t) {
  const first = BigInt(t.spans[0].start),
    end = t.spans.reduce((last, s) => (BigInt(s.end) > last ? BigInt(s.end) : last), first);
  const date = new Date(Number(first / 1000000n)),
    head = el('header', 'record');
  const top = el('div', 'record-top'),
    id = button('', () => copy(t.traceId), 'trace-stamp');
  id.title = 'Copy full trace ID';
  id.setAttribute('aria-label', 'Copy trace ID ' + t.traceId);
  id.append(el('span', '', 'Trace'), el('code', '', t.traceId.slice(0, 12)), glyph('copy'));
  const time = el(
    'time',
    'record-time',
    date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }),
  );
  time.dateTime = date.toISOString();
  top.append(id, time);
  const titleRow = el('div', 'record-title'),
    title = el('h1', 'feature-name');
  for (const [i, feature] of (t.features.length ? t.features : ['Unnamed trace']).entries()) {
    if (i) title.append(' · ');
    for (const part of feature.split(/([./])/)) {
      if (part === '.' || part === '/') title.append(el('span', 'feature-sep', part), el('wbr'));
      else title.append(document.createTextNode(part));
    }
  }
  const measure = el('div', 'measure'),
    duration = ms(Number(end - first) / 1e6),
    [value, unit] = duration.split(' ');
  measure.append(
    el('span', 'measure-label', 'Elapsed'),
    el('strong', '', value),
    el('span', 'measure-unit', unit),
  );
  const readout = el('div', 'timing-readout');
  readout.append(concurrency(t.spans, first, end), measure);
  titleRow.append(title, readout);
  const meta = el('div', 'record-meta');
  const issues = t.spans.filter((s) => s.status === 'error').length;
  meta.append(
    el('span', '', t.spans.length + ' ' + (t.spans.length === 1 ? 'span' : 'spans')),
    el('span', '', t.services.length + ' ' + (t.services.length === 1 ? 'service' : 'services')),
  );
  const state = el('span', issues ? 'record-error' : 'record-clear');
  state.append(
    el('i', '', issues ? '×' : '○'),
    issues ? issues + ' error ' + (issues === 1 ? 'span' : 'spans') : 'No error spans',
  );
  meta.append(state);
  head.append(top, titleRow, meta);
  return head;
}
