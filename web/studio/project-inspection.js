import { el, button } from '/dom.js';
import { stylePalette } from './style-palette.js';
export function styleExplorer(data, open, choose, embedded = false) {
  const root = el('section', 'style-workspace'),
    head = el('header', 'inspection-pagehead'),
    title = el('div');
  title.append(
    el('h2', '', 'Stylesheets'),
    el(
      'p',
      'subtle',
      data.rules.length + ' captured rules' + (data.limited ? ' · source limit reached' : ''),
    ),
  );
  head.append(title);
  const columns = el('div', 'style-columns'),
    aside = el('div', 'style-index'),
    detail = el('section', 'style-rule-detail'),
    label = el('label', 'studio-field', 'Find a rule'),
    search = el('input'),
    list = el('ul');
  search.type = 'search';
  search.placeholder = 'Selector, file or property';
  label.append(search);
  aside.append(label, list);
  columns.append(aside, detail);
  let limit = 180;
  function filterRules() {
    limit = 180;
    draw();
  }
  const palette = stylePalette(data.rules, filterRules);
  if (!embedded) root.append(head);
  if (palette.host) root.append(palette.host);
  root.append(columns);
  for (const error of data.errors)
    root.append(
      button(error.file + ' · ' + error.message, () => open(error.file, error.line), 'text-act'),
    );
  let current;
  function show(r) {
    current = r;
    detail.replaceChildren();
    for (const b of list.querySelectorAll('button'))
      b.setAttribute(
        'aria-pressed',
        String(b.dataset.key === r.file + ':' + r.line + ':' + r.selector),
      );
    detail.append(
      el('h3', '', r.selector),
      button(r.file + ':' + r.line, () => open(r.file, r.line), 'text-act'),
    );
    if (r.context.length) detail.append(el('p', 'subtle', r.context.join(' / ')));
    const props = el('dl', 'style-properties');
    for (const p of r.properties) {
      const value = el('dd');
      const paints = palette.colors(p),
        matched = paints.includes(palette.selectedColor());
      const property = el('dt', '', p.name);
      if (matched) property.dataset.colorMatch = '';
      for (const paint of paints) {
        const swatch = el('span', 'style-swatch');
        swatch.style.backgroundColor = paint;
        if (paint === palette.selectedColor()) swatch.dataset.colorMatch = '';
        value.append(swatch);
      }
      value.append(document.createTextNode(p.value));
      if (matched && p.line && p.line !== r.line)
        value.append(button('Line ' + p.line, () => open(r.file, p.line), 'text-act declaration-line'));
      props.append(property, value);
    }
    detail.append(props);
    if (choose)
      detail.append(
        button(
          'Work on this rule',
          () =>
            choose(
              { kind: 'source', origin: 'style-rule', file: r.file, line: r.line, captureHash: r.hash },
              { label: r.selector, evidence: 'styleRule' },
            ),
          'primary',
        ),
      );
  }
  function draw() {
    const query = search.value.trim().toLowerCase(),
      rows = data.rules.filter(
        (r) =>
          palette.matches(r) &&
          [r.file, r.selector, ...r.context, ...r.properties.flatMap((p) => [p.name, p.value])]
            .join(' ')
            .toLowerCase()
            .includes(query),
      );
    list.replaceChildren();
    for (const r of rows.slice(0, limit)) {
      const li = el('li'),
        b = button(r.selector, () => show(r), 'style-rule-choice');
      b.dataset.key = r.file + ':' + r.line + ':' + r.selector;
      b.title = r.file + ':' + r.line;
      li.append(b);
      list.append(li);
    }
    if (rows.length > limit) {
      const li = el('li'),
        more = Math.min(180, rows.length - limit);
      li.append(
        button(
          'Show ' + more + ' more ' + (more === 1 ? 'rule' : 'rules'),
          () => {
            const first = limit;
            limit += more;
            draw();
            list.querySelectorAll('.style-rule-choice')[first]?.focus();
          },
          'text-act',
        ),
      );
      list.append(li);
    }
    const currentIndex = rows.indexOf(current);
    if (rows.length) show(currentIndex >= 0 && currentIndex < limit ? current : rows[0]);
    else
      detail.replaceChildren(
        el(
          'p',
          'subtle',
          query
            ? 'No rules match this search and the current filters.'
            : 'No CSS selectors were found.',
        ),
      );
  }
  search.oninput = filterRules;
  draw();
  return root;
}
export function openStyleFile(host, file, load, open, choose) {
  const dialog = el('dialog', 'style-dialog'),
    head = el('header', 'style-dialog-head'),
    title = el('h2', '', file),
    close = button('Close', () => dialog.close(), 'quiet'),
    body = el('div'),
    note = el('p', 'subtle', 'Reading captured rules…');
  dialog.setAttribute('aria-label', 'Colors and rules in ' + file);
  head.append(title, close);
  body.append(note);
  dialog.append(head, body);
  host.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.showModal();
  close.focus({ preventScroll: true });
  const visit =
    (action) =>
    (...args) => {
      dialog.close();
      return action(...args);
    };
  load()
    .then((data) => {
      if (dialog.open && dialog.isConnected)
        body.replaceChildren(styleExplorer(data, visit(open), choose ? visit(choose) : null, true));
    })
    .catch((error) => {
      if (dialog.open) note.textContent = error.message;
    });
}
export function reportedLocations(host, rows, open, choose) {
  const stamp = JSON.stringify(rows ?? []);
  if (host.dataset.locations === stamp) return;
  host.dataset.locations = stamp;
  host.replaceChildren();
  host.hidden = !rows?.length;
  if (!rows?.length) return;
  host.append(el('h3', '', 'Source locations in output'));
  const list = el('ul', 'source-report-list');
  for (const r of rows) {
    const li = el('li'),
      title = r.file + ':' + r.line;
    li.append(button(title, () => open(r.file, r.line), 'text-act'));
    if (choose)
      li.append(
        button(
          'Work on this location',
          () =>
            choose(
              {
                kind: 'source',
                origin: 'diagnostic',
                file: r.file,
                line: r.line,
                column: r.column,
                captureHash: r.hash,
              },
              { label: title, evidence: 'diagnostic' },
            ),
          'quiet',
        ),
      );
    list.append(li);
  }
  host.append(list);
}
