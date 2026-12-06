import { evidencePaths } from './evidence-paths.js';
import {
  api,
  button,
  card,
  copy,
  el,
  empty,
  glyph,
  ms,
  table,
  traceLink,
  verification,
} from './dom.js';
import { diagram } from './diagram.js';
import { findingsView } from './investigation.js';
import { linkedSpans } from './span-links.js';
import { servicePalette, routeLayout, stationMap, serviceKey } from './route.js';

function facts(entries) {
  const node = el('dl', 'facts');
  for (const [k, v] of entries) if (v != null) node.append(el('dt', '', k), el('dd', '', v));
  return node;
}
function hierarchy(spans) {
  const children = new Map(),
    seen = new Set(),
    rows = [];
  for (const s of spans) {
    if (!children.has(s.parentId)) children.set(s.parentId, []);
    children.get(s.parentId).push(s);
  }
  function visit(root) {
    const stack = [{ span: root, branches: [] }];
    while (stack.length) {
      const item = stack.pop();
      if (seen.has(item.span.spanId)) continue;
      seen.add(item.span.spanId);
      rows.push(item);
      const next = children.get(item.span.spanId) ?? [];
      for (let i = next.length - 1; i >= 0; i--)
        stack.push({ span: next[i], branches: [...item.branches, i < next.length - 1].slice(-5) });
    }
  }
  const ids = new Set(spans.map((s) => s.spanId));
  for (const s of spans) if (!ids.has(s.parentId)) visit(s);
  for (const s of spans) if (!seen.has(s.spanId)) visit(s);
  return rows;
}

function codeText(line, filename) {
  const fragment = document.createDocumentFragment();
  if (!/\.[cm]?[jt]sx?$/i.test(filename)) {
    fragment.append(line);
    return fragment;
  }
  // Excerpts can begin in the middle of a file. Only color recognizable tokens on this line.
  const tokens =
    /(\/\/.*$|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b(?:async|await|break|case|catch|class|const|else|export|false|for|from|function|if|import|let|new|null|return|throw|true|try|undefined)\b|\b\d+(?:\.\d+)?\b)/g;
  let cursor = 0;
  for (const m of line.matchAll(tokens)) {
    fragment.append(line.slice(cursor, m.index));
    const token = m[0],
      kind = token.startsWith('//')
        ? 'comment'
        : /^['"]/.test(token)
          ? 'string'
          : /^\d/.test(token)
            ? 'number'
            : 'keyword';
    fragment.append(el('span', 'tok-' + kind, token));
    cursor = m.index + token.length;
  }
  fragment.append(line.slice(cursor));
  return fragment;
}

let sourceWrap;
const narrowSource = matchMedia('(max-width:820px)');
function syncWrap(control, lines) {
  const wrap = String(sourceWrap ?? narrowSource.matches);
  control.setAttribute('aria-pressed', wrap);
  lines.dataset.wrap = wrap;
}
narrowSource.addEventListener('change', () => {
  const control = document.querySelector('[data-wrap-toggle]'),
    lines = document.querySelector('.source-lines');
  if (control && lines) syncWrap(control, lines);
});
function renderSource(data, active, go) {
  const source = el('section', 'evidence');
  source.id = 'evidence-pane';
  const identity = el('div', 'source-ident'),
    caption = el('h2', 'dock-label', 'Source evidence');
  const title = el('h3', 'evidence-title', active.name);
  title.tabIndex = -1;
  const status = el(
    'span',
    'evidence-status ' + active.status,
    active.status === 'error' ? '×  Error' : active.status === 'ok' ? 'OK' : 'Status unset',
  );
  const byline = el('div', 'evidence-byline');
  byline.append(
    el('code', '', active.service),
    el('span', '', active.layer),
    el('span', '', ms(active.durationMs)),
  );
  identity.append(caption, title, byline, status);
  if (data.signals.httpStatus || data.signals.errorType || data.signals.exceptionTypes) {
    const signals = el('div', 'reported-signals');
    if (data.signals.httpStatus) signals.append(el('span', '', 'HTTP ' + data.signals.httpStatus));
    if (data.signals.errorType && data.signals.errorType !== String(data.signals.httpStatus))
      signals.append(el('span', '', 'Error type · ' + data.signals.errorType));
    if (data.signals.exceptionTypes)
      signals.append(el('span', '', 'Exception event · ' + data.signals.exceptionTypes.join(', ')));
    identity.append(signals);
  }
  const details = el('details', 'span-details'),
    summary = el('summary', '', 'Span details');
  summary.append(glyph('chevron'));
  details.append(
    summary,
    facts([
      ['Service', active.service],
      ['Version', active.version],
      ['Layer', active.layer],
      ['Span ID', active.spanId],
      ['Parent ID', active.parentId ?? 'Trace root'],
      ['Database', active.database],
      ['Operation', active.operation],
      ['HTTP response', data.signals.httpStatus],
      ['Error type', data.signals.errorType],
      ['Exception events', data.signals.exceptionTypes?.join(', ')],
      [
        'Link capture',
        data.links.capture === 'legacy' ? 'This capture predates outgoing link recording.' : null,
      ],
      ['Source method', data.source?.evidence],
      ['Time outside direct children', ms(data.timing.uncoveredMs)],
      ['Time covered by direct children', ms(data.timing.coveredMs)],
      ['Overlapping child time', data.timing.overlapMs ? ms(data.timing.overlapMs) : null],
      [
        'Timing bounds',
        data.timing.outsideWindowChildren
          ? 'Some child intervals extend outside this span.'
          : data.timing.crossServiceChildren
            ? 'Includes separately reported service clocks.'
            : null,
      ],
    ]),
  );
  const actions = el('div', 'source-actions');
  actions.append(details);
  actions.append(linkedSpans(active.traceId, active.spanId, data.links));
  if (data.source) {
    const action = button('Find observed impact', () => go('impact', active.spanId), 'evidence-link');
    action.append(glyph('next'));
    actions.append(action);
  }
  actions.append(button('Investigate execution', () => go('compare', active.spanId), 'evidence-link'));
  source.append(identity);
  if (!data.source) {
    source.append(el('p', 'no-location', 'This operation reported no source location.'), actions);
    return source;
  }
  const ref = data.source,
    location = ref.file + (ref.line ? ':' + ref.line : '');
  const editor = el('div', 'editor'),
    head = el('div', 'editor-file'),
    tools = el('div', 'editor-tools');
  const duplicate = button('', () => copy(location), 'icon-button');
  duplicate.setAttribute('aria-label', 'Copy source location');
  duplicate.title = 'Copy source location';
  duplicate.append(glyph('copy'));
  const filepath = el('code', 'source-path');
  const pieces = ref.file.split('/');
  const leaf = pieces.pop() + (ref.line ? ':' + ref.line : '');
  for (const part of pieces) filepath.append(part + '/', document.createElement('wbr'));
  filepath.append(el('span', 'filename-leaf', leaf));
  head.append(glyph('file'), filepath, tools);
  editor.append(head);
  if (data.excerpt.lines) {
    const code = el('div', 'source-lines');
    code.setAttribute('role', 'region');
    code.setAttribute('aria-label', 'Source excerpt');
    code.tabIndex = 0;
    code.style.setProperty(
      '--digits',
      String(String(data.excerpt.first + data.excerpt.lines.length - 1).length),
    );
    const wrapButton = button('', changeWrap, 'icon-button');
    wrapButton.dataset.wrapToggle = '';
    wrapButton.setAttribute('aria-label', 'Wrap source lines');
    wrapButton.title = 'Wrap source lines';
    wrapButton.append(glyph('wrap'));
    function changeWrap() {
      sourceWrap = wrapButton.getAttribute('aria-pressed') !== 'true';
      syncWrap(wrapButton, code);
    }
    syncWrap(wrapButton, code);
    tools.append(wrapButton);
    data.excerpt.lines.forEach((line, i) => {
      const n = data.excerpt.first + i,
        row = el('div', 'code-line' + (n === ref.line ? ' active' : ''));
      const number = el('span', 'line-no', n);
      number.setAttribute('aria-hidden', 'true');
      const contents = el('code', 'line-code');
      contents.append(codeText(line, ref.file));
      row.append(number, contents);
      code.append(row);
    });
    editor.append(code);
  } else
    editor.append(
      el('p', 'excerpt-state', verification[data.excerpt.state] ?? 'Source excerpt unavailable'),
    );
  tools.append(duplicate);
  const attribution = el('div', 'attribution');
  attribution.append(
    glyph('location'),
    el('span', '', verification[data.excerpt.state] ?? data.excerpt.state),
  );
  if (ref.symbol) attribution.append(el('code', '', ref.symbol));
  editor.append(attribution);
  source.append(editor, actions);
  return source;
}

let registerState = {};
function spanRegister(t, active, go) {
  const section = el('div', 'register'),
    field = el('div', 'register-filter'),
    label = el('label', '', 'Find a span');
  label.htmlFor = 'find-span';
  const search = el('input');
  search.id = 'find-span';
  search.type = 'search';
  search.placeholder = 'Operation, file or service';
  search.value = registerState.filter;
  field.append(label, search);
  const count = el('span', 'register-count');
  count.setAttribute('role', 'status');
  field.append(count);
  section.append(field);
  const header = el('div', 'register-heading');
  for (const label of ['Operation', 'Service / layer', 'Reported time', 'Duration'])
    header.append(el('span', '', label));
  const rows = el('div', 'register-rows');
  section.append(header, rows);
  const ordered = hierarchy(t.spans),
    start = BigInt(t.spans[0].start),
    end = t.spans.reduce((a, s) => (BigInt(s.end) > a ? BigInt(s.end) : a), start),
    range = Math.max(1, Number(end - start));
  function draw(filter) {
    rows.replaceChildren();
    const needle = filter.trim().toLowerCase();
    for (const { span: s } of ordered) {
      if (
        needle &&
        ![s.name, s.service, s.layer, s.source?.file, s.status].some((v) =>
          v?.toLowerCase().includes(needle),
        )
      )
        continue;
      const row = button('', () => go('execution', s.spanId), 'operation');
      row.dataset.spanId = s.spanId;
      row.setAttribute('aria-pressed', String(active.spanId === s.spanId));
      row.setAttribute(
        'aria-label',
        s.name + ', ' + s.service + ', ' + s.status + ', ' + ms(s.durationMs),
      );
      const name = el('span', 'register-name');
      name.append(
        el('i', 'register-state ' + s.status, s.status === 'error' ? '×' : '○'),
        el('strong', '', s.name),
      );
      const service = el('span', 'register-service', s.service + ' / ' + s.layer);
      const track = el('span', 'register-track'),
        bar = el('i');
      bar.style.left = (100 * Number(BigInt(s.start) - start)) / range + '%';
      bar.style.width = (100 * Number(BigInt(s.end) - BigInt(s.start))) / range + '%';
      track.append(bar);
      row.append(name, service, track, el('span', 'strip-time', ms(s.durationMs)));
      rows.append(row);
    }
    count.textContent = rows.childElementCount + ' / ' + ordered.length;
    if (!rows.children.length) rows.append(el('p', 'register-empty', 'No matching spans.'));
  }
  search.oninput = () => {
    registerState.filter = search.value;
    draw(search.value);
  };
  draw(search.value);
  return section;
}

function cursorKeys(root, layout) {
  root.addEventListener('keydown', (e) => {
    if (
      !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) ||
      !e.target.matches('[data-span-id]')
    )
      return;
    const rows = [...root.querySelectorAll('[data-span-id]')].filter((b) => b.getClientRects().length),
      i = rows.indexOf(e.target);
    if (i < 0) return;
    if (
      layout &&
      !e.target.classList.contains('operation') &&
      ['ArrowLeft', 'ArrowRight'].includes(e.key)
    ) {
      e.preventDefault();
      const node = layout.byId.get(e.target.dataset.spanId);
      const id = e.key === 'ArrowLeft' ? node.span.parentId : node.children[0]?.span.spanId;
      rows.find((row) => row.dataset.spanId === id)?.focus();
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? rows.length - 1
          : Math.max(
              0,
              Math.min(rows.length - 1, i + (['ArrowDown', 'ArrowRight'].includes(e.key) ? 1 : -1)),
            );
    rows[next].focus();
  });
}

export async function execution(t, selected, go, previousPane) {
  const layout = routeLayout(t);
  if (registerState.id !== t.traceId)
    registerState = { id: t.traceId, mode: layout ? 'route' : 'list', filter: '' };
  const active =
    t.spans.find((s) => s.spanId === selected) ??
    t.spans.find((s) => t.errorLeaves.includes(s.spanId)) ??
    t.spans[0];
  const work = el('div', 'execution-work'),
    sheet = el('section', 'route-sheet');
  sheet.id = 'path-pane';
  const heading = el('div', 'route-heading'),
    identity = el('div', 'route-id');
  identity.append(el('h2', '', 'Execution path'));
  heading.append(identity);
  if (layout) identity.append(serviceKey(layout));
  else identity.append(el('span', 'fine', t.spans.length + ' recorded spans'));
  const options = el('div', 'view-switch');
  options.setAttribute('role', 'group');
  options.setAttribute('aria-label', 'Path presentation');
  const display = el('div', 'path-display');
  cursorKeys(display, layout);
  function setMode(mode) {
    registerState.mode = mode;
    for (const b of options.children) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    display.replaceChildren(
      mode === 'route' && layout ? stationMap(layout, active, go) : spanRegister(t, active, go),
    );
  }
  if (layout) {
    for (const [key, title] of [
      ['route', 'Route'],
      ['list', 'Span list'],
    ]) {
      const b = button(title, () => setMode(key), 'mode-button');
      b.dataset.mode = key;
      options.append(b);
    }
    heading.append(options);
  }
  sheet.append(heading, display);
  setMode(layout ? registerState.mode : 'list');
  const data = await api('get_source', { traceId: t.traceId, spanId: active.spanId });
  const switcher = el('div', 'pane-switch');
  switcher.setAttribute('role', 'group');
  switcher.setAttribute('aria-label', 'Execution panels');
  const setPane = (value) => {
    work.dataset.pane = value;
    for (const b of switcher.children) b.setAttribute('aria-pressed', String(b.dataset.pane === value));
  };
  for (const [key, label, id] of [
    ['path', 'Execution path', 'path-pane'],
    ['source', 'Source evidence', 'evidence-pane'],
  ]) {
    const b = button(key === 'path' ? 'Path' : 'Source', () => setPane(key), 'pane-button');
    b.setAttribute('aria-label', label);
    if (key === 'source' && active.source?.line)
      b.append(el('span', 'pane-line', 'L' + active.source.line));
    b.dataset.pane = key;
    b.setAttribute('aria-controls', id);
    switcher.append(b);
  }
  setPane(previousPane ?? (selected ? 'source' : 'path'));
  work.append(switcher, sheet, renderSource(data, active, go));
  return work;
}

export async function architecture(t) {
  const box = card('Observed architecture'),
    select = el('select');
  const label = el('label', 'field', 'Diagram scope'),
    toolbar = el('div', 'toolbar');
  select.append(
    new Option('Selected execution', 'trace'),
    new Option('All retained executions', 'archive'),
  );
  label.append(select);
  toolbar.append(label);
  box.body.append(toolbar);
  const content = el('div');
  box.body.append(content);
  let revision = 0;
  async function draw() {
    const request = ++revision;
    try {
      const map = await api('get_graph', select.value === 'archive' ? {} : { traceId: t.traceId });
      if (revision !== request) return;
      const labels = new Map(map.nodes.map((n) => [n.id, n.service + ' / ' + n.layer]));
      content.replaceChildren();
      const services = [
        ...new Set([...t.spans.map((s) => s.service), ...map.nodes.map((n) => n.service)]),
      ];
      const palette = servicePalette(services);
      palette.services = palette.services.filter((s) => map.nodes.some((n) => n.service === s));
      if (map.nodes.length) content.append(serviceKey(palette));
      if (map.nodes.length && map.nodes.length <= 60) content.append(diagram(map, palette.ink));
      else if (map.nodes.length > 60)
        content.append(
          el(
            'p',
            '',
            'The diagram exceeds 60 nodes. The table and Mermaid export include every observed edge.',
          ),
        );
      content.append(button('Copy Mermaid', () => copy(map.mermaid)));
      if (map.edges.length)
        content.append(
          table(
            ['Caller', 'Callee', 'Calls'],
            map.edges.map((e) => [labels.get(e.from), labels.get(e.to), e.calls]),
          ),
        );
      else content.append(el('p', '', 'No parent-to-child edges were observed.'));
    } catch (error) {
      if (revision === request) content.replaceChildren(el('p', 'error-text', error.message));
    }
  }
  select.onchange = () => void draw();
  await draw();
  return box.node;
}

export async function impactView(t, selected, go) {
  const entries = new Map();
  for (const s of t.spans)
    if (s.source) {
      const key = JSON.stringify([s.source.file, s.source.symbol]);
      if (!entries.has(key)) entries.set(key, s);
    }
  if (!entries.size)
    return empty('No attributed source', 'Impact lookup needs a recorded file on at least one span.');
  const active =
    t.spans.find((s) => s.spanId === selected && s.source) ?? entries.values().next().value;
  const box = card('Observed feature impact'),
    picker = el('select'),
    label = el('label', 'field', 'File and symbol');
  for (const [key, s] of entries) {
    const opt = el('option', '', s.source.file + (s.source.symbol ? ' · ' + s.source.symbol : ''));
    opt.value = s.spanId;
    opt.selected = key === JSON.stringify([active.source.file, active.source.symbol]);
    picker.append(opt);
  }
  picker.onchange = () => go('impact', picker.value);
  label.append(picker);
  box.body.append(label);
  const data = await api('find_impact', { file: active.source.file, symbol: active.source.symbol });
  if (data.features.length)
    box.body.append(
      table(
        ['Feature', 'Traces', 'Matching spans', 'Example'],
        data.features.map((f) => [
          f.feature,
          f.traces,
          f.spans,
          traceLink(f.exampleTraceId, f.exampleTraceId.slice(0, 8)),
        ]),
      ),
    );
  else box.body.append(el('p', '', 'No named ancestor feature was observed for this source.'));
  if (
    active.source.line &&
    active.source.captureHash &&
    ['runtime-hash', 'map-content', 'workspace-at-ingest'].includes(active.source.verification)
  ) {
    const report = await api('explain_source', {
      file: active.source.file,
      line: active.source.line,
      sourceHash: active.source.captureHash,
      ...(active.source.column && { column: active.source.column }),
    }).catch(() => ({ unavailable: true }));
    box.body.append(
      evidencePaths(report, location.origin, { title: 'This source position', showEmpty: true }),
    );
  }
  if (data.unattributedSpans)
    box.body.append(
      el('p', 'fine', data.unattributedSpans + ' matching spans have no attributable feature.'),
    );
  return box.node;
}

export async function contextView(t, selected, go) {
  const packet = await api('get_context', { traceId: t.traceId, spanId: selected ?? undefined });
  const box = card('Agent context', packet.spans.length + ' of ' + packet.spanCount + ' spans');
  const compact = JSON.stringify(packet),
    actions = el('div', 'toolbar');
  actions.append(
    button('Copy JSON', () => copy(compact), 'primary'),
    button('Download JSON', () => {
      const blob = URL.createObjectURL(new Blob([compact], { type: 'application/json' })),
        link = el('a');
      link.href = blob;
      link.download = 'tracecode-' + t.traceId + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(blob), 1000);
    }),
    el('span', 'fine', compact.length.toLocaleString() + ' characters · get_context'),
  );
  actions.children[0].prepend(glyph('copy'));
  actions.children[1].prepend(glyph('download'));
  const files = new Map();
  for (const span of packet.spans) {
    if (!span.source?.file) continue;
    if (!files.has(span.source.file)) files.set(span.source.file, new Set());
    if (span.source.line) files.get(span.source.file).add(span.source.line);
  }
  const label = el('label', 'field', 'Context scope'),
    scope = el('select');
  scope.append(new Option('Whole execution', ''));
  const focus =
    t.spans.find((s) => s.spanId === selected) ??
    t.spans.find((s) => t.errorLeaves.includes(s.spanId)) ??
    t.spans[0];
  scope.append(new Option('Selected call · ' + focus.name, focus.spanId));
  scope.value = selected ?? '';
  scope.onchange = () => go('context', scope.value || undefined);
  label.append(scope);
  actions.prepend(label);
  box.body.append(actions);
  if (packet.focus)
    box.body.append(
      el(
        'p',
        'fine',
        packet.spans.length +
          ' of ' +
          packet.focus.eligibleSpans +
          ' eligible spans from the selected call, its recorded ancestors and immediate children.',
      ),
    );
  if (files.size) {
    const index = el('ul', 'file-index');
    for (const [name, lines] of files) {
      const row = el('li');
      row.append(
        el('code', '', name),
        el(
          'span',
          '',
          lines.size
            ? (lines.size === 1 ? 'Line ' : 'Lines ') + [...lines].sort((a, b) => a - b).join(', ')
            : 'File attribution',
        ),
      );
      index.append(row);
    }
    box.body.append(el('h3', 'files-title', 'Included source files'), index);
  }
  const details = el('details', 'packet-details'),
    summary = el('summary', '', 'View JSON');
  summary.append(glyph('chevron'));
  details.append(summary, el('pre', 'packet', JSON.stringify(packet, null, 2)));
  box.body.append(details);
  return box.node;
}

export async function comparison(t) {
  const box = card('Compare executions');
  const { traces } = await api('list_traces', { feature: t.features[0], limit: 100 });
  const key = 'tracecode-baseline-' + (t.features[0] ?? 'unnamed');
  let saved;
  try {
    saved = localStorage.getItem(key);
  } catch {
    /* Browser storage can be disabled. */
  }
  const choices = traces.filter((s) => s.traceId !== t.traceId);
  const row = el('div', 'toolbar'),
    field = el('label', 'field', 'Baseline execution'),
    picker = el('select');
  const placeholder = el('option', '', 'Select a baseline');
  placeholder.value = '';
  picker.append(placeholder);
  for (const s of choices) {
    const label =
      (s.features[0] ?? 'Unnamed trace') +
      ' · ' +
      s.traceId.slice(0, 8) +
      ' · ' +
      (s.errors ? s.errors + ' error spans' : 'no recorded errors');
    const time = new Date(Number(BigInt(s.started) / 1000000n)).toLocaleTimeString();
    const o = el('option', '', time + ' · ' + label);
    o.value = s.traceId;
    picker.append(o);
  }
  if (choices.some((s) => s.traceId === saved)) picker.value = saved;
  field.append(picker);
  const out = el('div');
  let revision = 0;
  async function update() {
    const tick = ++revision,
      before = picker.value;
    out.replaceChildren();
    if (!before) {
      out.append(
        el(
          'p',
          '',
          'Choose another retained execution of this feature. The selected trace is the candidate.',
        ),
      );
      return;
    }
    try {
      const diff = await api('compare_traces', { before, after: t.traceId });
      if (tick !== revision) return;
      for (const note of diff.warnings) out.append(el('div', 'warning', note));
      const versionText = (entries) =>
        entries.map((s) => s.service + ' ' + s.version).join(', ') || 'Unreported';
      const versionInfo = el('details', 'compared-versions'),
        versionLabel = el('summary', '', 'Service versions');
      versionInfo.append(
        versionLabel,
        facts([
          ['Baseline', versionText(diff.versions.before)],
          ['Candidate', versionText(diff.versions.after)],
        ]),
      );
      if (!diff.different) out.append(el('p', '', 'Rooted paths, call counts and error counts match.'));
      for (const [label, marker, items] of [
        ['Added paths', '+', diff.added],
        ['Removed paths', '−', diff.removed],
        ['Changed paths', '~', diff.changed],
      ]) {
        if (!items.length) continue;
        const heading = el('h3', 'group', label);
        const rows = items.map((p) => {
          const name = el('div', 'diff-name'),
            path = el('div', 'diff-path');
          const mark = el('i', 'diff-mark', marker);
          mark.setAttribute('aria-hidden', 'true');
          path.append(el('strong', '', p.path.at(-1)));
          const ancestors = p.path.slice(0, -1);
          if (ancestors.length)
            path.append(
              el('small', '', (p.depth + 1 > p.path.length ? '… → ' : '') + ancestors.join(' → ')),
            );
          name.append(mark, path);
          const delta = (a, b) => (a == null || a === b ? String(b) : a + ' → ' + b);
          return [name, delta(p.beforeCount, p.count), delta(p.beforeErrors, p.errors)];
        });
        out.append(heading, table(['Operation and parent path', 'Calls', 'Error spans'], rows));
      }
      out.append(versionInfo);
    } catch (e) {
      if (tick === revision) out.append(el('p', 'error-text', e.message));
    }
  }
  picker.onchange = () => {
    saved = picker.value;
    try {
      localStorage.setItem(key, picker.value);
    } catch {}
    void update();
  };
  row.append(
    field,
    button('Use current as baseline', () => {
      try {
        localStorage.setItem(key, t.traceId);
        saved = t.traceId;
      } catch {
        out.replaceChildren(
          el(
            'p',
            'error-text',
            'This browser could not save the baseline. Use the baseline selector on the other execution.',
          ),
        );
        return;
      }
      revision++;
      out.replaceChildren(el('p', '', 'Baseline selected. Open another execution to compare it.'));
    }),
  );
  const findings = el('div');
  findings.setAttribute('aria-busy', 'true');
  findings.append(el('p', 'fine', 'Checking earlier executions…'));
  box.body.append(findings, row, out);
  // Manual comparison stays available while the archive reader is working.
  void api('investigate_trace', { traceId: t.traceId })
    .then((report) => {
      findings.replaceChildren(findingsView(report));
      const representative = report.history.representativeTraceId;
      if (!representative) return;
      if (!choices.some((s) => s.traceId === representative))
        picker.append(
          new Option('Earlier matching run · ' + representative.slice(0, 8), representative),
        );
      if (!picker.value && saved === representative) {
        picker.value = representative;
        void update();
      }
      row.append(
        button('Use representative baseline', () => {
          picker.value = representative;
          picker.onchange();
        }),
      );
    })
    .catch((error) =>
      findings.replaceChildren(el('p', 'error-text', 'Investigation unavailable. ' + error.message)),
    )
    .finally(() => findings.removeAttribute('aria-busy'));
  await update();
  return box.node;
}
