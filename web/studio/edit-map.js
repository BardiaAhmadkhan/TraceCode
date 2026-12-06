import { el, button } from '/dom.js';

const rangeText = (band) =>
  band.first === band.last
    ? 'line ' + band.first
    : (band.count < band.last - band.first + 1 ? band.count + ' lines within ' : 'lines ') +
      band.first +
      '–' +
      band.last;

export function diffCodeLine(sign, text, before, after) {
  const line = el('div', 'diff-line ' + (sign === '+' ? 'plus' : sign === '-' ? 'minus' : 'context'));
  line.append(
    el('span', 'line-number', before ?? ''),
    el('span', 'line-number', after ?? ''),
    el('span', 'diff-sign', sign),
    el('code', '', text || ' '),
  );
  return line;
}

export function editLocationMap(data, sheet, anchors) {
  if (!data?.sections.length) return null;
  const nav = el('nav', 'edit-locations');
  nav.setAttribute('aria-label', 'Edit locations');
  const head = el('header'),
    title = el('h4', '', 'Edit locations'),
    count = el(
      'small',
      'subtle',
      data.sections.length === data.total
        ? data.total + ' sections'
        : data.sections.length + ' of ' + data.total + ' sections in preview',
    );
  head.append(title, count);
  const bands = el('div', 'edit-bands'),
    marks = [],
    sections = data.sections;
  let current = 0;
  const select = el('select');
  select.setAttribute('aria-label', 'Select an edit');
  for (const [i, section] of sections.entries()) {
    const parts = [];
    if (section.before) parts.push('removed ' + rangeText(section.before));
    if (section.after) parts.push('added ' + rangeText(section.after));
    select.add(new Option('Edit ' + (section.index + 1) + ' · ' + parts.join(', '), String(i)));
  }
  function choose(index, scroll = true) {
    current = index;
    select.value = String(index);
    prev.disabled = index === 0;
    next.disabled = index === sections.length - 1;
    const chosen = sections[index].index;
    for (const [mark, id] of marks) mark.toggleAttribute('data-selected', id === chosen);
    for (const [i, anchor] of anchors.entries()) anchor.toggleAttribute('data-selected', i === chosen);
    if (scroll) {
      const target = anchors[chosen];
      sheet.scrollTop +=
        target.getBoundingClientRect().top - sheet.getBoundingClientRect().top - sheet.clientTop;
    }
  }
  select.onchange = () => choose(Number(select.value));
  for (const [key, label] of [
    ['before', 'Before'],
    ['after', 'After'],
  ]) {
    const row = el('div', 'edit-band'),
      track = el('div', 'edit-track'),
      total = data[key];
    track.dataset.revision = key;
    const targets = [];
    for (const [i, section] of sections.entries()) {
      const band = section[key];
      if (!band || !total) continue;
      for (const [first, last] of band.runs) {
        const tick = el('span', 'edit-tick'),
          start = (first - 1) / total,
          end = last / total;
        tick.style.setProperty('--start', 100 * start + '%');
        tick.style.setProperty('--length', 100 * (end - start) + '%');
        tick.title = 'Edit ' + (section.index + 1) + ' · ' + label + ' ' + rangeText(band);
        marks.push([tick, section.index]);
        targets.push({ i, start, end });
        track.append(tick);
      }
    }
    if (targets.length)
      track.onclick = (event) => {
        const bounds = track.getBoundingClientRect(),
          position = (event.clientX - bounds.left) / bounds.width;
        const distance = (item) => Math.max(0, item.start - position, position - item.end);
        const closest = targets.reduce((best, item) => (distance(item) < distance(best) ? item : best));
        choose(closest.i);
      };
    track.setAttribute('aria-hidden', 'true');
    row.append(
      el('span', 'edit-band-name', label),
      track,
      el('small', '', total.toLocaleString() + (total === 1 ? ' line' : ' lines')),
    );
    bands.append(row);
  }
  const tools = el('div', 'edit-map-tools'),
    prev = button('‹', () => choose(current - 1), 'edit-step'),
    next = button('›', () => choose(current + 1), 'edit-step'),
    go = button(
      'Go to edit',
      () => {
        choose(current);
        anchors[sections[current].index].focus({ preventScroll: true });
      },
      'text-act',
    );
  prev.setAttribute('aria-label', 'Previous edit');
  next.setAttribute('aria-label', 'Next edit');
  go.setAttribute('aria-label', 'Go to selected edit');
  for (const [i, anchor] of anchors.entries()) {
    anchor.tabIndex = -1;
    anchor.dataset.editIndex = String(i);
  }
  tools.append(prev, select, next, go);
  nav.append(head, bands, tools);
  choose(0, false);
  return nav;
}
