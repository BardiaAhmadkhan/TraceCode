import { el, button, glyph, ms } from '/dom.js';

const layers = new Map([
  ['ui', 'Interface'],
  ['http', 'Requests'],
  ['external', 'Requests'],
  ['server', 'Backend'],
  ['middleware', 'Backend'],
  ['internal', 'Backend'],
  ['messaging', 'Backend'],
  ['database', 'Database'],
]);
const order = ['Interface', 'Requests', 'Backend', 'Database', 'Other'];
export const layerName = (layer) => layers.get(layer) ?? 'Other';
export function evidenceGroups(spans) {
  return order
    .map((name) => ({ name, spans: spans.filter((s) => layerName(s.layer) === name) }))
    .filter((g) => g.spans.length);
}
const clicks = new Map([
  ['Click a', 'Link clicked'],
  ['Click button', 'Button clicked'],
  ['Click input', 'Input clicked'],
  ['Click select', 'List clicked'],
  ['Click form', 'Form clicked'],
]);
export const operationTitle = (span) => (span.layer === 'ui' && clicks.get(span.name)) || span.name;
const failed = (span) => span.status === 'error' || span.httpStatus >= 400;
const located = (span) => !!(span.source?.file && span.source.line);
const nanoOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function recordedTimings(spans, inspect) {
  // Subtract integer timestamps before converting to floating point. Browser entry
  // markers can be microseconds apart even when their epoch timestamps are very large.
  const timed = [];
  for (const span of spans) {
    if (!/^\d{1,20}$/.test(span.start) || !/^\d{1,20}$/.test(span.end)) continue;
    const start = BigInt(span.start),
      end = BigInt(span.end);
    if (end >= start)
      timed.push({ span, start, end, length: end - start, layer: layerName(span.layer) });
  }
  if (timed.length < 2) return null;
  const first = timed.reduce((a, b) => (b.start < a ? b.start : a), timed[0].start),
    last = timed.reduce((a, b) => (b.end > a ? b.end : a), timed[0].end),
    longest = timed.reduce((a, b) => (b.length > a ? b.length : a), 0n);
  const clock = timed[0].span;
  const shared = timed.every(
    ({ span }) => span.service === clock.service && (span.clockId ?? null) === (clock.clockId ?? null),
  );
  const markers = shared && !longest;
  const extent = shared ? last - first : longest;
  if (!extent) return null;
  const ranked = timed.toSorted(
    (a, b) =>
      Number(failed(b.span)) - Number(failed(a.span)) ||
      Number(located(b.span)) - Number(located(a.span)) ||
      nanoOrder(b.length, a.length) ||
      nanoOrder(a.start, b.start),
  );
  const chronological = timed.toSorted(
    (a, b) => nanoOrder(a.start, b.start) || nanoOrder(b.length, a.length),
  );
  const chosen = new Set();
  if (timed.length <= 6) for (const item of timed) chosen.add(item);
  else {
    for (const name of order) {
      const item = ranked.find((x) => x.layer === name);
      if (item) chosen.add(item);
    }
    const extras = markers
      ? [
          chronological.at(-1),
          chronological[0],
          chronological[Math.floor(chronological.length / 2)],
          ...ranked,
        ]
      : ranked;
    for (const item of extras) {
      if (chosen.size >= 4) break;
      chosen.add(item);
    }
  }
  const rows = (
    shared ? chronological : ranked.toSorted((a, b) => nanoOrder(b.length, a.length))
  ).filter((item) => chosen.has(item));
  // Instant markers have no duration. When they crowd the same pixels, show
  // their recorded order and print the exact elapsed value beside each marker.
  const instants = markers ? [...new Set(rows.map((x) => x.start))] : [];
  const orderScale =
    markers && instants.some((v, i) => i > 0 && Number(v - instants[i - 1]) / Number(extent) < 0.08);
  const ordinals = new Map(instants.map((v, i) => [v, i]));
  const nav = el('nav', 'evidence-timings');
  nav.setAttribute('aria-label', 'Recorded operation timings');
  const heading = el('div', 'timings-head');
  heading.append(
    el('h3', '', markers ? 'Recorded sequence' : shared ? 'Recorded timing' : 'Operation durations'),
    el('span', '', shared ? ms(Number(extent) / 1e6) : 'By duration'),
  );
  const key = el(
    'p',
    'timing-key',
    orderScale
      ? 'Event order · times from first event'
      : markers
        ? 'Elapsed from first event'
        : shared
          ? 'Start and duration'
          : 'Each system uses its own clock',
  );
  nav.append(heading, key);
  nav.dataset.scale = orderScale ? 'order' : shared ? 'elapsed' : 'duration';
  for (const { span, start, length, layer } of rows) {
    const row = button('', () => inspect(span, layer), 'timing-jump');
    row.dataset.operation = span.spanId;
    const label = el('span', 'timing-name', operationTitle(span).replace(/^Entered (?=\S)/, ''));
    const duration = ms(Number(length) / 1e6),
      track = el('span', 'timing-track'),
      bar = el('i', 'timing-bar');
    const left = orderScale
      ? (100 * ordinals.get(start)) / Math.max(1, instants.length - 1)
      : shared
        ? (100 * Number(start - first)) / Number(extent)
        : 0;
    bar.style.setProperty('--begin', left + '%');
    bar.style.setProperty('--length', (100 * Number(length)) / Number(extent) + '%');
    if (!length) bar.classList.add('instant');
    if (failed(span)) {
      row.classList.add('timing-failed');
      label.prepend(el('b', 'timing-error', '!'));
    }
    track.setAttribute('aria-hidden', 'true');
    track.append(bar);
    const elapsed = ms(Number(start - first) / 1e6);
    const value = length ? duration : shared ? (start === first ? 'Start' : '+' + elapsed) : 'Event';
    const detail =
      layer +
      ' · ' +
      span.name +
      ' · ' +
      (length ? duration : shared ? elapsed + ' after first event' : 'Recorded event') +
      (failed(span) ? ' · Reported error' : '');
    row.setAttribute('aria-label', 'Inspect ' + detail);
    row.title = detail + (located(span) ? ' · ' + span.source.file + ':' + span.source.line : '');
    row.append(label, track, el('span', 'timing-value', value));
    nav.append(row);
  }
  if (rows.length < spans.length)
    nav.append(el('small', 'timings-limit', rows.length + ' of ' + spans.length + ' operations shown'));
  return nav;
}

export function workflowMatrix(steps, inspect) {
  const sets = steps.map((s) => new Set((s.layers ?? []).map(layerName)));
  const counts = steps.map((step) => {
    if (step.available === false || !step.layerCounts) return null;
    const groups = new Map();
    for (const [layer, n] of Object.entries(step.layerCounts)) {
      if (!Number.isSafeInteger(n) || n < 0) return null;
      const key = layerName(layer);
      groups.set(key, (groups.get(key) ?? 0) + n);
    }
    return groups;
  });
  const columns = order.filter((name) => sets.some((l) => l.has(name)));
  if (steps.length < 2 || columns.length < 2) return null;
  const wrap = el('div', 'workflow-matrix'),
    table = el('table');
  const maximum = Math.max(1, ...counts.flatMap((row) => (row ? [...row.values()] : [])));
  table.append(el('caption', '', 'Recorded operations by system'));
  const head = table.createTHead().insertRow(),
    body = table.createTBody();
  for (const name of ['Step', ...columns]) {
    const cell = el('th', '', name);
    cell.scope = 'col';
    head.append(cell);
  }
  for (const [i, step] of steps.entries()) {
    const row = body.insertRow(),
      label = el('th');
    label.scope = 'row';
    const name =
      step.available !== false && inspect
        ? button(step.label, () => inspect(step.traceId), 'text-act')
        : el('span', '', step.label);
    if (name.localName === 'button') name.dataset.inspectTrace = step.traceId;
    label.append(el('span', 'workflow-ordinal', String(i + 1)), name);
    if (step.available !== false) {
      const files = step.files ?? [],
        count = step.operations + ' ' + (step.operations === 1 ? 'operation' : 'operations');
      if (files.length) {
        const details = el('details', 'workflow-file-key');
        details.append(
          el('summary', '', files.length + (files.length === 1 ? ' source file' : ' source files')),
        );
        for (const f of files) details.append(el('code', '', f));
        label.append(details);
      } else label.append(el('small', 'workflow-count', count));
    }
    row.append(label);
    if (step.available === false) {
      const cell = row.insertCell();
      cell.colSpan = columns.length;
      cell.textContent = step.ambiguous ? 'Multiple recording roots' : 'Recording unavailable';
      continue;
    }
    for (const col of columns) {
      const cell = row.insertCell(),
        present = sets[i].has(col);
      const amount = counts[i]?.get(col);
      if (present && amount > 0) {
        const meter = el('span', 'workflow-meter'),
          ink = el('i');
        ink.style.width = (100 * amount) / maximum + '%';
        meter.setAttribute('aria-hidden', 'true');
        meter.append(ink);
        const reading = el('span', 'workflow-reading');
        reading.append(
          el('span', '', String(amount)),
          el('span', 'sr-only', amount === 1 ? ' recorded operation' : ' recorded operations'),
          meter,
        );
        cell.append(reading);
      } else {
        const mark = present ? glyph('check') : el('span', '', '—');
        mark.setAttribute('aria-hidden', 'true');
        cell.append(mark, el('span', 'sr-only', present ? 'Recorded' : 'No recorded operation'));
      }
      cell.dataset.present = String(present);
    }
  }
  wrap.append(table);
  return wrap;
}
