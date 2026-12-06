import { button, el, glyph } from '/dom.js';
import { renderProse } from './assistant-prose.js';
import { approaches } from './task-intent.js';

const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const yearFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });
const compact = (text) =>
  String(text ?? '')
    .trim()
    .replace(/\s+/gu, ' ');

function highlight(node, text, match, start = 0) {
  if (!match) {
    node.textContent = text;
    return;
  }
  node.replaceChildren(
    (start ? '… ' : '') + text.slice(start, match.index),
    el('mark', '', match[0]),
    text.slice(match.index + match[0].length),
  );
}

function dayHeading(date, today, yesterday) {
  const head = el('h3', 'request-day-label');
  if (!date) {
    head.textContent = 'Date unavailable';
    return head;
  }
  const key = date.toDateString();
  const relative =
    key === today.toDateString() ? 'Today' : key === yesterday.toDateString() ? 'Yesterday' : '';
  const calendar = (date.getFullYear() === today.getFullYear() ? dayFormat : yearFormat).format(date);
  head.append(
    el('span', '', relative || calendar),
    el('small', '', relative ? calendar : weekday.format(date)),
  );
  return head;
}

function detail(row, actions) {
  const body = el('div', 'request-detail'),
    facts = el('dl', 'request-facts');
  function fact(label, value) {
    if (value) facts.append(el('dt', '', label), el('dd', '', value));
  }
  const context = [
    row.title && row.title !== 'Project conversation' ? row.title : '',
    row.sourceFiles > 0
      ? row.sourceFiles + (row.sourceFiles === 1 ? ' source file' : ' source files')
      : '',
  ];
  fact('Context', context.filter(Boolean).join(' · '));
  fact('Approach', approaches[row.intent]?.title);
  fact('Success check', row.outcome);
  fact('Reference image', row.image && row.image + ' · Attach again to reuse.');
  if (facts.childNodes.length) body.append(facts);
  if (row.answer) {
    const answer = el('details', 'past-answer');
    const heading = el('summary', '', row.partial ? 'Read partial reply' : 'Read reply');
    heading.prepend(glyph('chevron'));
    answer.append(heading);
    answer.ontoggle = () => {
      if (answer.open && !heading.nextElementSibling) answer.append(renderProse(row.answer));
    };
    body.append(answer);
  }
  body.append(actions);
  return body;
}

export function bindRecentRequests({ currentProject, call, labelOf, onRestore }) {
  const dialog = document.querySelector('#history-dialog'),
    list = dialog.querySelector('#history-list'),
    filter = dialog.querySelector('#history-filter'),
    tools = dialog.querySelector('#history-tools'),
    count = dialog.querySelector('#history-count'),
    close = dialog.querySelector('#close-history');
  let generation = 0,
    days = [],
    entries = [];
  let mutations = Promise.resolve();
  const empty = el('div', 'request-empty');
  list.after(empty);
  const current = (p, rev) => dialog.open && currentProject() === p && rev === generation;

  function message(title, description, action) {
    empty.replaceChildren(el('p', 'request-empty-title', title));
    if (description) empty.append(el('p', '', description));
    if (action) empty.append(action);
    empty.hidden = false;
  }
  function filterList() {
    const words = compact(filter.value);
    const literal = words.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&').replaceAll(' ', '\\s+');
    const pattern = words ? new RegExp(literal, 'iu') : null;
    let visible = 0;
    for (const item of entries) {
      const match = pattern?.exec(item.text);
      item.section.hidden = !!pattern && !match;
      if (item.section.hidden) continue;
      visible++;
      highlight(item.full, item.original, pattern?.exec(item.original));
      if (!match) {
        item.preview.textContent = item.text;
        continue;
      }
      // Show why a long request matched, even if the words are several paragraphs in.
      const at = match.index,
        boundary = item.text.lastIndexOf(' ', at - 24);
      const lead = at <= 48 ? 0 : at - boundary <= 48 ? boundary + 1 : at;
      highlight(item.preview, item.text, match, lead);
    }
    for (const group of days) group.hidden = !group.querySelector('.history-entry:not([hidden])');
    count.textContent = words
      ? visible + ' of ' + entries.length
      : entries.length === 20
        ? 'Latest 20 requests'
        : entries.length + (entries.length === 1 ? ' request' : ' requests');
    empty.hidden = visible > 0;
    if (visible) return;
    if (entries.length) {
      message(
        'No matching requests',
        'Try another word from the original message.',
        button(
          'Clear search',
          () => {
            filter.value = '';
            filterList();
            filter.focus();
          },
          'text-act',
        ),
      );
    } else {
      count.textContent = '';
      tools.hidden = true;
      message('No requests yet', 'Messages you send from the Coding desk will appear here.');
      if (document.activeElement === filter || document.activeElement === document.body) close.focus();
    }
  }

  function makeEntry(row, date, p, rev) {
    const section = el('details', 'history-entry'),
      summary = el('summary', 'request-summary'),
      words = el('span', 'request-words'),
      text = compact(row.task) || 'Untitled request',
      preview = el('span', 'request-preview-words', text),
      full = el('span', 'request-full-words', row.task || text),
      meta = el(
        'span',
        'request-meta',
        (row.delivery === 'question' ? 'Question' : 'Change request') + ' · ' + labelOf(row.provider),
      );
    section.name = 'recent-project-request';
    words.append(preview, full);
    const time = el('time', 'request-time', date ? clock.format(date) : '');
    if (date) {
      time.dateTime = date.toISOString();
      time.title = fullDate.format(date);
    }
    summary.append(words, meta, time, glyph('chevron'));
    section.append(summary);
    section.ontoggle = () => {
      if (!section.open || summary.nextElementSibling) return;
      const actions = el('div', 'history-actions');
      const reuse = button(
        'Reuse wording',
        () => {
          const draft = document.querySelector('#task').value.trim();
          if (
            draft &&
            draft !== row.task &&
            !window.confirm('Replace the current draft with this request?')
          )
            return;
          dialog.close();
          onRestore(row);
        },
        'quiet',
      );
      const forget = button(
        'Forget request',
        async () => {
          if (forget.getAttribute('aria-disabled') === 'true') return;
          forget.setAttribute('aria-disabled', 'true');
          try {
            const update = mutations.then(() => call('removeRequest', { project: p, id: row.id }));
            mutations = update.then(
              () => {},
              () => {},
            );
            const rows = await update;
            if (!current(p, rev)) return;
            const visible = entries.filter((e) => !e.section.hidden),
              index = visible.findIndex((e) => e.section === section);
            const next = visible[index + 1] ?? visible[index - 1];
            const ownedFocus = section.contains(document.activeElement);
            displayRows(rows, p, rev);
            if (ownedFocus) {
              const match =
                entries.find((item) => item.row.id === next?.row.id && !item.section.hidden) ??
                entries.find((item) => !item.section.hidden);
              (match?.summary ?? (tools.hidden ? close : filter)).focus();
            }
          } catch (error) {
            if (!current(p, rev)) return;
            let notice = actions.querySelector('[role="alert"]');
            if (!notice) {
              notice = el('p', 'request-error');
              notice.setAttribute('role', 'alert');
              actions.append(notice);
            }
            notice.textContent = error.message;
          } finally {
            forget.removeAttribute('aria-disabled');
          }
        },
        'text-act',
      );
      actions.append(reuse, forget);
      section.append(detail(row, actions));
    };
    return { row, section, summary, preview, text, full, original: row.task || text };
  }

  function displayRows(rows, p, rev) {
    const content = document.createDocumentFragment(),
      available = new Map(entries.map((item) => [item.row.id, item]));
    const focused = document.activeElement,
      top = list.scrollTop;
    days = [];
    entries = [];
    const today = new Date(),
      yesterday = new Date(today),
      groups = new Map();
    yesterday.setDate(yesterday.getDate() - 1);
    for (const row of rows) {
      const stamp = new Date(row.stamp),
        date = row.stamp != null && Number.isFinite(stamp.getTime()) ? stamp : null;
      const key = date?.toDateString() ?? '';
      if (!groups.has(key)) {
        const group = el('section', 'request-day'),
          bucket = el('div', 'request-day-entries');
        group.append(dayHeading(date, today, yesterday), bucket);
        groups.set(key, bucket);
        days.push(group);
        content.append(group);
      }
      const prior = available.get(row.id);
      const item =
        prior &&
        (prior.section.open || prior.section.contains(focused)) &&
        JSON.stringify(prior.row) === JSON.stringify(row)
          ? prior
          : makeEntry(row, date, p, rev);
      groups.get(key).append(item.section);
      entries.push(item);
    }
    list.replaceChildren(content);
    filterList();
    list.scrollTop = top;
    if (list.contains(focused)) focused.focus({ preventScroll: true });
  }

  async function open() {
    const p = currentProject(),
      rev = ++generation;
    if (!p) return;
    days = [];
    entries = [];
    filter.value = '';
    tools.hidden = false;
    count.textContent = '';
    list.replaceChildren();
    message('Reading requests…');
    if (!dialog.open) dialog.showModal();
    filter.focus();
    try {
      await mutations;
      if (!current(p, rev)) return;
      const rows = await call('requestHistory', { project: p });
      if (!current(p, rev)) return;
      displayRows(rows, p, rev);
      list.scrollTop = 0;
    } catch (error) {
      if (!current(p, rev)) return;
      tools.hidden = true;
      message('Requests could not be loaded.', error.message, button('Try again', open, 'quiet'));
      close.focus();
    }
  }

  filter.oninput = () => {
    if (entries.length) {
      filterList();
      list.scrollTop = 0;
    }
  };
  close.onclick = () => dialog.close();
  document.querySelector('#open-history').onclick = open;
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    generation++;
    entries = [];
    days = [];
    list.replaceChildren();
    empty.replaceChildren();
  });
}
