import { el, button, glyph } from '/dom.js';
import { layerName, workflowMatrix } from './evidence-navigation.js';
import { workflowLabel } from './selection-attachments.js';

const $ = (s) => document.querySelector(s);
const localTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const quantity = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);
function actionName(label) {
  const raw = String(label || 'Recorded action').trim(),
    parts = /^(Click|Edit|Change|Submit)\s+(.+)$/s.exec(raw);
  const text = parts?.[2] ?? raw;
  return { verb: parts?.[1] ?? '', name: text.replace(/\s+[↗→]\s*$/, '').trim() || text };
}
function recordedTime(stamp) {
  const date = new Date(stamp),
    time = el('time');
  if (stamp != null && Number.isFinite(date.getTime())) {
    time.dateTime = date.toISOString();
    time.textContent = localTime.format(date);
  }
  return time;
}
function stepTimeline(steps, inspect) {
  const ol = el('ol', 'recording-steps'),
    counts = steps
      .filter((s) => s.available !== false && Number.isSafeInteger(s.operations))
      .map((s) => s.operations);
  const maximum = Math.max(0, ...counts),
    vary = counts.some((n) => n !== maximum);
  ol.setAttribute('aria-label', 'Recorded steps');
  for (const [i, s] of steps.entries()) {
    const row = el('li', 'recording-step'),
      body = el('div', 'step-body'),
      ordinal = el('span', 'step-number', String(i + 1));
    const { verb, name } = actionName(s.label),
      available = s.available !== false;
    ordinal.setAttribute('aria-hidden', 'true');
    row.dataset.available = String(available);
    const action =
      inspect && available ? button('', () => inspect(s.traceId), 'step-open') : el('div', 'step-open');
    action.append(el('strong', '', name));
    if (inspect && available) {
      action.dataset.inspectTrace = s.traceId;
      action.setAttribute('aria-label', 'Inspect step ' + (i + 1) + ' · ' + s.label);
      action.title = 'Inspect ' + s.label;
      action.append(glyph('next'));
    }
    body.append(action);
    const meta = el('div', 'step-meta');
    if (available) {
      const systems = [...new Set((s.layers ?? []).map(layerName))];
      const description = [verb, ...systems].filter(Boolean).join(' · ');
      if (description) meta.append(el('span', '', description));
      if (s.files?.length) {
        const details = el('details', 'step-files'),
          files = el('ul');
        details.append(el('summary', '', quantity(s.files.length, 'source file')));
        for (const f of s.files) {
          const li = el('li');
          li.append(el('code', '', f));
          files.append(li);
        }
        details.append(files);
        meta.append(details);
      }
    } else
      meta.append(
        el('span', 'step-missing', s.ambiguous ? 'Multiple recording roots' : 'Recording unavailable'),
      );
    body.append(meta);
    row.append(ordinal, body);
    if (available && Number.isSafeInteger(s.operations)) {
      const metric = el('div', 'step-ops');
      metric.append(el('span', '', quantity(s.operations, 'operation')));
      if (vary && maximum) {
        const meter = el('span', 'step-meter'),
          bar = el('i');
        meter.setAttribute('aria-hidden', 'true');
        bar.style.width = (100 * s.operations) / maximum + '%';
        meter.append(bar);
        metric.append(meter);
      }
      row.append(metric);
    }
    ol.append(row);
  }
  return ol;
}
export function createRecordingHistory({ current, post, use, inspect }) {
  const dialog = $('#recorded-workflows'),
    list = $('#recorded-list'),
    library = $('#recorded-library'),
    panel = $('#recorded-detail'),
    message = $('#recorded-status'),
    search = $('#recorded-search');
  let sequence = 0,
    epoch = 0,
    project,
    selected,
    fromDesk,
    trigger,
    rows = [],
    removing = new Set();
  function close() {
    sequence++;
    if (dialog.open) dialog.close();
  }
  function entries() {
    return [...list.querySelectorAll('button[data-recording]')];
  }
  function filter() {
    const term = search.value.trim().toLocaleLowerCase();
    for (const b of entries())
      b.closest('li').hidden = !b.textContent.toLocaleLowerCase().includes(term);
    $('#recorded-no-match').hidden = entries().some((b) => !b.closest('li').hidden);
  }
  function summaryTitle(r) {
    const first = actionName(r.first).name,
      last = actionName(r.last || r.first).name;
    return first === last ? last : first + ' → ' + last;
  }
  function drawLibrary() {
    library.hidden = rows.length < 2;
    $('#recorded-filter').hidden = rows.length < 5;
    if (rows.length < 5) search.value = '';
    $('#recorded-library-title').textContent = quantity(rows.length, 'recording');
    list.replaceChildren();
    for (const r of rows) {
      const li = el('li'),
        b = button('', () => void select(r.id), 'recording-entry');
      b.dataset.recording = r.id;
      b.title = summaryTitle(r);
      b.setAttribute('aria-pressed', String(r.id === selected));
      b.append(el('strong', '', actionName(r.last || r.first).name));
      if (r.first !== r.last && r.count > 1)
        b.append(el('span', 'recording-from', 'From ' + actionName(r.first).name));
      const meta = el('small');
      meta.append(quantity(r.count, 'step') + ' · ', recordedTime(r.stamp));
      b.append(meta);
      li.append(b);
      list.append(li);
    }
    filter();
  }
  function empty() {
    panel.removeAttribute('aria-busy');
    panel.replaceChildren();
    const area = el('div', 'recording-empty');
    area.append(
      glyph('route'),
      el('h3', '', 'No saved workflows'),
      el('p', '', 'Record a workflow in the application preview to see its steps here.'),
    );
    panel.append(area);
    message.textContent = 'There are no saved recordings.';
  }
  async function select(id, place) {
    const entry = rows.find((r) => r.id === id);
    if (!entry) return;
    const rev = ++sequence;
    selected = id;
    message.textContent = 'Reading recorded evidence…';
    panel.setAttribute('aria-busy', 'true');
    panel.replaceChildren(el('p', 'recording-loading', 'Opening recording…'));
    for (const b of entries()) b.setAttribute('aria-pressed', String(b.dataset.recording === id));
    try {
      const row = await post('workflow', { project, action: 'review', id });
      if (rev !== sequence || current()?.id !== project || !dialog.open) return;
      const steps = row.steps,
        kept = row.selection.traceIds.length;
      const recorded = steps.filter((s) => s.available !== false);
      const ops = recorded.reduce(
        (sum, s) => sum + (Number.isSafeInteger(s.operations) ? s.operations : 0),
        0,
      );
      const files = new Set(recorded.flatMap((s) => s.files ?? []));
      const head = el('div', 'recording-summary'),
        stats = el('div', 'recording-stats');
      head.append(recordedTime(entry.stamp), el('h3', '', actionName(entry.last || entry.first).name));
      stats.append(el('span', '', quantity(steps.length, 'recorded step')));
      if (recorded.length && recorded.every((s) => Number.isSafeInteger(s.operations)))
        stats.append(
          el('span', '', quantity(ops, kept === steps.length ? 'operation' : 'available operation')),
        );
      if (files.size) stats.append(el('span', '', quantity(files.size, 'source file')));
      head.append(stats);
      const area = el('div', 'recording-body');
      if (row.incomplete || kept < steps.length)
        area.append(
          el(
            'p',
            'recording-notice',
            kept
              ? quantity(kept, 'step') +
                  ' available to attach. The other evidence could not be recovered.'
              : 'The evidence for these steps is unavailable.',
          ),
        );
      const inspectStep =
        inspect && current()?.canInspect
          ? (trace) => {
              const place = {
                recording: id,
                trace,
                systems: !!matrix && !matrix.hidden,
                filter: search.value,
                fromDesk,
              };
              trigger = null;
              close();
              inspect(trace, place);
            }
          : null;
      const timeline = stepTimeline(steps, inspectStep),
        matrix = workflowMatrix(steps, inspectStep);
      const bar = el('div', 'recording-view');
      bar.append(el('h4', '', 'Recorded steps'));
      if (matrix) {
        const controls = el('div', 'recording-switch');
        controls.setAttribute('role', 'group');
        controls.setAttribute('aria-label', 'Evidence view');
        const views = [timeline, matrix],
          buttons = [];
        for (const [i, title] of ['Steps', 'Systems'].entries()) {
          const b = button(
            title,
            () => {
              for (const [j, view] of views.entries()) {
                view.hidden = i !== j;
                buttons[j].setAttribute('aria-pressed', String(i === j));
              }
              bar.firstElementChild.textContent = i ? 'Operations by system' : 'Recorded steps';
            },
            'recording-view-option',
          );
          b.setAttribute('aria-pressed', String(i === 0));
          buttons.push(b);
          controls.append(b);
        }
        matrix.hidden = true;
        bar.append(controls);
      }
      area.append(bar, timeline);
      if (matrix) area.append(matrix);
      const footer = el('footer', 'recording-actions');
      const attach = button(
        kept === steps.length ? 'Use workflow' : 'Use ' + quantity(kept, 'available step'),
        () => {
          trigger = null;
          close();
          use(
            row.selection,
            { label: workflowLabel(recorded), evidence: 'workflow', keepDraft: true },
            fromDesk,
          );
        },
        'primary',
      );
      attach.disabled = !kept;
      const remove = button(
        'Remove from list',
        () => {
          const question = el('span', 'remove-question', 'Remove this recording from the list?');
          const keep = button(
            'Keep recording',
            () => {
              footer.replaceChildren(remove, attach);
              remove.focus();
            },
            'quiet',
          );
          const confirm = button(
            'Remove recording',
            async () => {
              if (removing.has(id)) return;
              const opened = epoch,
                owner = project;
              removing.add(id);
              confirm.disabled = true;
              try {
                await post('workflow', { project: owner, id, action: 'forget' });
                if (opened !== epoch || !dialog.open || current()?.id !== owner) return;
                const index = rows.findIndex((r) => r.id === id);
                rows = rows.filter((r) => r.id !== id);
                drawLibrary();
                if (selected === id) {
                  const next = rows[Math.min(index, rows.length - 1)];
                  if (next) void select(next.id);
                  else {
                    selected = null;
                    empty();
                  }
                }
                (
                  entries().find((b) => b.dataset.recording === selected && !b.closest('[hidden]')) ??
                  $('#recorded-close')
                ).focus();
              } catch (error) {
                if (opened === epoch && selected === id) {
                  question.textContent = error.message;
                  confirm.disabled = false;
                }
              } finally {
                removing.delete(id);
              }
            },
            'quiet remove-confirm',
          );
          footer.replaceChildren(question, keep, confirm);
          keep.focus();
        },
        'recording-remove',
      );
      footer.append(remove, attach);
      panel.replaceChildren(head, area, footer);
      if (place?.recording === id) {
        if (place.systems && matrix) bar.querySelectorAll('button')[1]?.click();
        const surface = matrix && !matrix.hidden ? matrix : timeline;
        surface.querySelector('[data-inspect-trace="' + CSS.escape(place.trace) + '"]')?.focus();
      }
      panel.removeAttribute('aria-busy');
      message.textContent =
        actionName(entry.last || entry.first).name +
        ', ' +
        quantity(steps.length, 'recorded step') +
        (kept < steps.length ? ' · ' + kept + ' available' : '');
    } catch (error) {
      if (rev !== sequence) return;
      panel.removeAttribute('aria-busy');
      const area = el('div', 'recording-empty');
      area.append(
        el('p', '', error.message),
        button('Try again', () => void select(id), 'quiet'),
      );
      panel.replaceChildren(area);
      message.textContent = error.message;
    }
  }
  function open(buttonElement, desk = false, place) {
    const p = current();
    if (!p) return;
    epoch++;
    if (project !== p.id) selected = null;
    project = p.id;
    rows = p.rows.slice();
    fromDesk = desk;
    trigger = buttonElement;
    if (place?.recording) selected = place.recording;
    search.value = place?.filter ?? '';
    drawLibrary();
    dialog.showModal();
    if (!rows.length) {
      empty();
      $('#recorded-close').focus();
      return;
    }
    void select(rows.find((r) => r.id === selected)?.id ?? rows[0].id, place);
    if (rows.length > 1)
      entries()
        .find((b) => b.dataset.recording === selected)
        ?.focus();
    else $('#recorded-title').focus();
  }
  search.oninput = filter;
  list.onkeydown = (e) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const visible = entries().filter((b) => !b.closest('li').hidden),
      i = visible.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const next =
      visible[
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? visible.length - 1
            : Math.min(visible.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))
      ];
    next.focus();
    if (next.dataset.recording !== selected) void select(next.dataset.recording);
  };
  $('#recorded-close').onclick = close;
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    epoch++;
    sequence++;
    if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus({ preventScroll: true });
  });
  return { open, close };
}
