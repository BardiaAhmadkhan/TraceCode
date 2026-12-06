import { api, button, clock, el, empty, glyph, traceLink } from './dom.js';
import { execution, architecture, comparison, contextView, impactView } from './views.js';
import { overview } from './overview.js';
import { refreshVisibleLinks } from './span-links.js';

const intro = document.querySelector('#intro'),
  panel = document.querySelector('#panel'),
  nav = document.querySelector('#views');
const filter = document.querySelector('#feature-filter'),
  list = document.querySelector('#trace-list'),
  pager = document.querySelector('#pager');
const connection = document.querySelector('#connection'),
  archive = document.querySelector('.archive');
const archiveToggle = document.querySelector('#archive-toggle'),
  refreshButton = document.querySelector('#refresh');
const narrow = matchMedia('(max-width: 820px)');
const views = {
  execution: [execution, 'Execution', 'Execution', 'tree'],
  architecture: [architecture, 'Architecture', 'Map', 'map'],
  impact: [impactView, 'Impact', 'Impact', 'impact'],
  compare: [comparison, 'Compare', 'Compare', 'compare'],
  context: [contextView, 'Agent context', 'Context', 'braces'],
};
const pageSize = 20;
const symptomForm = document.querySelector('#symptom-form'),
  searchFeedback = document.querySelector('#search-feedback'),
  searchState = document.querySelector('#search-state');
let symptoms = null;
let archiveRevision;
let offset = 0,
  loaded = [],
  demo = false,
  generation = 0,
  lastKey = '',
  archiveTask = 0,
  lastFeatures = '';
let cachedTrace, focusAfter;
function route() {
  return new URLSearchParams(location.hash.slice(1));
}
function destination(id, view = 'execution', span) {
  const to = new URLSearchParams({ trace: id });
  if (view !== 'execution') to.set('view', view);
  if (span) to.set('span', span);
  return '#' + to.toString();
}
function jump(id, view, span) {
  const next = destination(id, view, span);
  if (location.hash === next) void show();
  else location.hash = next;
}

function showRows(data) {
  const selected = route().get('trace');
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.rowId : null;
  list.replaceChildren();
  let previousDay;
  for (const s of data.spans ?? data.traces) {
    const time = new Date(Number(BigInt(s.started) / 1000000n));
    const day = time.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    if (day !== previousDay) {
      list.append(el('h3', 'archive-day', day));
      previousDay = day;
    }
    const link = traceLink(s.traceId, '');
    link.dataset.rowId = s.traceId + (s.spanId ?? '');
    if (s.spanId) link.href = destination(s.traceId, 'execution', s.spanId);
    link.dataset.traceId = s.traceId;
    if (s.spanId) link.dataset.matchId = s.spanId;
    const active = s.traceId === selected && (!s.spanId || s.spanId === route().get('span'));
    link.className = 'trace-item' + (active ? ' selected' : '');
    if (active) link.setAttribute('aria-current', 'true');
    const first = el('span', 'archive-first');
    const indicator = el('i', 'state-mark ' + (s.errors || s.status === 'error' ? 'error' : 'clear'));
    indicator.setAttribute('aria-hidden', 'true');
    first.append(
      indicator,
      el('span', 'trace-title', s.name ?? (s.features.join(', ') || 'Unnamed trace')),
    );
    const meta = el('span', 'archive-meta');
    meta.append(el('time', '', clock(s.started)), el('code', '', s.traceId.slice(0, 8)));
    const status = el(
      'span',
      'archive-status',
      s.spanId
        ? [
            s.service,
            s.status === 'unset' ? 'Status unset' : s.status.toUpperCase(),
            s.httpStatus && 'HTTP ' + s.httpStatus,
            s.errorType && s.errorType !== String(s.httpStatus) && s.errorType,
          ]
            .filter(Boolean)
            .join(' · ')
        : s.errors
          ? s.errors + ' error ' + (s.errors === 1 ? 'span' : 'spans')
          : 'No error spans',
    );
    link.append(first, meta, status);
    list.append(link);
  }
  if (data.traces && !data.traces.length)
    list.append(el('p', 'fine archive-empty', 'No executions in this selection.'));
  if (focusedId)
    list.querySelector('[data-row-id="' + focusedId + '"]')?.focus({ preventScroll: true });
  pager.replaceChildren();
  if (offset)
    pager.append(
      button(
        'Newer',
        () => {
          offset = Math.max(0, offset - pageSize);
          void refresh(true);
        },
        'compact',
      ),
    );
  if (data.nextOffset != null)
    pager.append(
      button(
        'Older',
        () => {
          offset = data.nextOffset;
          void refresh(true);
        },
        'compact',
      ),
    );
}

function setConnection(online) {
  const label = online ? 'Collector online' : 'Collector unavailable';
  if (connection.querySelector('.connection-long').textContent === label) return;
  connection.classList.toggle('online', online);
  connection.querySelector('.connection-long').textContent = label;
  connection.querySelector('.connection-short').textContent = online ? 'Online' : 'Offline';
}
async function refresh(force = false, chooseFirst = false) {
  const seq = ++archiveTask;
  const inSearch = symptoms !== null && archive.open;
  try {
    const [features, data] = await Promise.all([
      api('list_features'),
      api(inSearch ? 'search_spans' : 'list_traces', {
        ...(inSearch && symptoms),
        feature: filter.value || undefined,
        limit: pageSize,
        offset: !inSearch && symptoms ? 0 : offset,
      }),
    ]);
    if (seq !== archiveTask) return;
    const encoded = JSON.stringify(features.features.map((f) => f.feature));
    if (encoded !== lastFeatures) {
      const selected = filter.value;
      filter.replaceChildren(new Option('All features', ''));
      for (const f of features.features) filter.append(new Option(f.feature, f.feature));
      if (selected && !features.features.some((f) => f.feature === selected))
        filter.append(new Option(selected, selected));
      filter.value = selected;
      lastFeatures = encoded;
    }
    if (inSearch) {
      const key = JSON.stringify([data, location.hash, offset, symptoms]);
      if (force || key !== lastKey) {
        showRows(data);
        searchFeedback.textContent = data.spans.length
          ? offset === 0 && data.nextOffset === null
            ? data.spans.length + ' matching ' + (data.spans.length === 1 ? 'operation' : 'operations')
            : 'Matching operations ' +
              (offset + 1) +
              '–' +
              (offset + data.spans.length) +
              (data.nextOffset != null ? ' · more available' : '')
          : 'No retained operations match these filters.';
        if (data.coverage?.olderSpansMayLackSignals)
          searchFeedback.textContent +=
            ' Some older spans in this selection predate HTTP and error-type recording.';
        lastKey = key;
      }
      setConnection(true);
      return;
    }
    searchFeedback.textContent = '';
    const id = route().get('trace'),
      current = data.traces.find((s) => s.traceId === id);
    loaded = data.traces;
    const key = JSON.stringify([loaded, id, offset]);
    if (key !== lastKey || force) {
      showRows(data);
      lastKey = key;
    }
    setConnection(true);
    if ((!id || chooseFirst) && loaded.length) jump(loaded[0].traceId);
    else if (chooseFirst && !loaded.length) {
      history.replaceState(
        null,
        '',
        location.pathname + (filter.value ? '#' + new URLSearchParams({ feature: filter.value }) : ''),
      );
      await show(true);
    } else if (
      force ||
      (current && cachedTrace?.traceId === id && cachedTrace.spans.length !== current.spanCount)
    )
      await show(true);
    else if (data.revision !== archiveRevision && !archive.open) {
      try {
        await refreshVisibleLinks(panel);
      } catch (error) {
        if (seq !== archiveTask || id !== route().get('trace')) return;
        if (error.status === 404) await show(true);
        else return; // Retry the independent evidence read on the next archive poll.
      }
    }
    if (seq === archiveTask && !archive.open) archiveRevision = data.revision;
  } catch (error) {
    if (seq !== archiveTask) return;
    if (inSearch) {
      list.replaceChildren();
      pager.replaceChildren();
      searchFeedback.textContent = 'Search unavailable. ' + error.message;
      lastKey = '';
      return;
    }
    setConnection(false);
    if (force || !loaded.length) panel.replaceChildren(empty('Archive unavailable', error.message));
  }
}

function navigation(id, selected, view) {
  if (!nav.children.length) {
    for (const [key, [, name, short, icon]] of Object.entries(views)) {
      const link = el('a', 'tab');
      link.dataset.view = key;
      link.setAttribute('aria-label', name);
      link.append(glyph(icon), el('span', 'tab-long', name), el('span', 'tab-short', short));
      nav.append(link);
    }
  }
  for (const link of nav.children) {
    link.href = destination(id, link.dataset.view, selected);
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function waiting() {
  intro.replaceChildren(el('h1', 'waiting-title', 'Execution workbench'));
  nav.replaceChildren();
  const state = filter.value
    ? empty('No observed executions', 'No retained trace has the feature ' + filter.value + '.')
    : empty(
        'Waiting for a trace',
        demo
          ? 'Calculate a shipping quote in the Dispatch sample to see the request and its source.'
          : 'Send OTLP/HTTP JSON spans to /v1/traces. Captured executions will appear here.',
      );
  if (demo) {
    const a = el('a', 'primary', 'Open sample app');
    a.href = '/demo';
    a.append(glyph('next'));
    state.append(a);
  }
  panel.replaceChildren(state);
  panel.removeAttribute('aria-busy');
  document.title = 'TraceCode · Execution workbench';
}

async function show(reload = false) {
  const seq = ++generation,
    params = route(),
    id = params.get('trace'),
    selected = params.get('span');
  const view = Object.hasOwn(views, params.get('view')) ? params.get('view') : 'execution';
  for (const link of list.querySelectorAll('.trace-item')) {
    const active =
      link.dataset.traceId === id && (!link.dataset.matchId || link.dataset.matchId === selected);
    link.classList.toggle('selected', active);
    if (active) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  if (!id) {
    cachedTrace = undefined;
    waiting();
    return;
  }
  const intent = focusAfter;
  focusAfter = undefined;
  const focused = document.activeElement;
  try {
    const t =
      !reload && cachedTrace?.traceId === id ? cachedTrace : await api('get_trace', { traceId: id });
    if (seq !== generation) return;
    if (cachedTrace !== t || !intro.firstElementChild?.classList.contains('record')) {
      const priorDetail = intro.contains(focused) ? focused.closest('button,summary')?.tagName : null;
      intro.replaceChildren(overview(t));
      if (priorDetail) intro.querySelector(priorDetail.toLowerCase())?.focus({ preventScroll: true });
      const missing = t.gaps.missingParents.length,
        cycles = t.gaps.cycleMembers.length;
      if (missing || cycles)
        intro.append(
          el(
            'div',
            'warning',
            missing + ' missing parents · ' + cycles + ' cycle members. Some paths are incomplete.',
          ),
        );
    }
    cachedTrace = t;
    document.title = (t.features.join(', ') || 'Unnamed trace') + ' · TraceCode';
    navigation(id, selected, view);
    panel.setAttribute('aria-busy', 'true');
    const go = (next, span) => {
      focusAfter = next === 'execution' ? 'span' : next;
      jump(id, next, span);
    };
    const oldPane = panel.querySelector('.execution-work')?.dataset.pane;
    const content = await views[view][0](t, selected, go, reload ? oldPane : undefined);
    if (seq !== generation) return;
    panel.replaceChildren(content);
    if (intent === 'evidence') {
      panel.querySelector('.evidence-title')?.focus();
    } else if (intent === 'span') {
      const target = narrow.matches
        ? panel.querySelector('.evidence-title')
        : [...panel.querySelectorAll('[data-span-id][aria-pressed="true"]')].find(
            (b) => b.getClientRects().length,
          );
      target?.focus({ preventScroll: true });
      if (narrow.matches && !inView(target))
        panel.querySelector('.pane-switch')?.scrollIntoView({ block: 'start' });
    } else if (intent === 'compare') {
      const h = panel.querySelector('h2');
      if (h) {
        h.tabIndex = -1;
        h.focus({ preventScroll: !narrow.matches });
      }
    } else if (intent === 'impact' || intent === 'context')
      panel.querySelector('select')?.focus({ preventScroll: true });
    else if (focused?.dataset.spanId)
      [...panel.querySelectorAll('[data-span-id="' + focused.dataset.spanId + '"]')]
        .find((b) => b.getClientRects().length)
        ?.focus({ preventScroll: true });
  } catch (error) {
    if (seq === generation) {
      cachedTrace = undefined;
      intro.replaceChildren(el('h1', 'waiting-title', 'Execution unavailable'));
      nav.replaceChildren();
      panel.replaceChildren(empty('Could not load this trace', error.message));
    }
  } finally {
    if (seq === generation) panel.removeAttribute('aria-busy');
  }
}
function inView(target) {
  if (!target) return false;
  const r = target.getBoundingClientRect();
  return r.top >= 0 && r.bottom <= innerHeight;
}

archiveToggle.prepend(glyph('archive'));
archiveToggle.onclick = () => {
  if (!archive.open) {
    archive.showModal();
    archiveToggle.setAttribute('aria-expanded', 'true');
    filter.focus();
    if (symptoms) void refresh(true);
  }
};
document.querySelector('#archive-close').onclick = () => archive.close();
archive.addEventListener('close', () => {
  archiveToggle.setAttribute('aria-expanded', 'false');
});
archive.addEventListener('click', (event) => {
  if (event.target === archive) {
    const rect = archive.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    )
      archive.close();
  }
});
list.addEventListener('click', (event) => {
  if (
    event.target.closest('a') &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey &&
    archive.open
  ) {
    if (event.target.closest('[data-match-id]')) focusAfter = 'evidence';
    archive.close();
    if (event.target.closest('a').hash === location.hash && focusAfter) void show(true);
  }
});
symptomForm.onsubmit = (event) => {
  event.preventDefault();
  const values = Object.fromEntries(
    [...new FormData(symptomForm)].map(([k, v]) => [k, v.trim()]).filter(([, v]) => v),
  );
  if (values.traceId) values.traceId = values.traceId.toLowerCase();
  if (values.traceId && /^0+$/.test(values.traceId)) {
    symptomForm.elements.traceId.setCustomValidity('Enter a nonzero trace ID.');
    symptomForm.reportValidity();
    return;
  }
  if (values.errorType && !/^[A-Za-z0-9_][A-Za-z0-9_.$:+-]{0,127}$/.test(values.errorType)) {
    symptomForm.elements.errorType.setCustomValidity(
      'Enter an error type identifier, such as TimeoutError.',
    );
    symptomForm.reportValidity();
    return;
  }
  if (!Object.keys(values).length && !filter.value) {
    symptomForm.elements.service.setCustomValidity(
      'Choose a feature or enter at least one operation filter.',
    );
    symptomForm.reportValidity();
    return;
  }
  symptoms = values;
  offset = 0;
  searchState.textContent = 'Filters applied';
  void refresh(true);
};
const resetValidity = () => {
  for (const name of ['service', 'traceId', 'errorType'])
    symptomForm.elements[name].setCustomValidity('');
};
symptomForm.oninput = resetValidity;
symptomForm.onreset = () => {
  resetValidity();
  symptoms = null;
  offset = 0;
  searchState.textContent = '';
  void refresh(true);
};
filter.onchange = () => {
  resetValidity();
  if (symptoms && !Object.keys(symptoms).length && !filter.value) {
    symptoms = null;
    searchState.textContent = '';
  }
  offset = 0;
  void refresh(true, true);
};
refreshButton.append(glyph('refresh'));
refreshButton.onclick = () => void refresh(true);
document.querySelector('.skip').onclick = (event) => {
  event.preventDefault();
  document.querySelector('#main').focus();
};
window.addEventListener('hashchange', () => void show());
panel.addEventListener('click', (event) => {
  if (
    event.target.closest('[data-linked-span]') &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey
  )
    focusAfter = 'evidence';
});
try {
  const response = await fetch('/api/info');
  const info = await response.json();
  demo = info.demo;
  document.querySelector('#studio-link').hidden = info.studio === false;
  document.querySelector('#demo-link').hidden = !demo;
} catch {
  setConnection(false);
}
const initialFeature = route().get('feature');
if (initialFeature) {
  filter.append(new Option(initialFeature, initialFeature));
  filter.value = initialFeature;
}
await refresh(true);
setInterval(() => {
  if (!document.hidden) void refresh();
}, 4000);
