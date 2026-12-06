import { el, button, table } from '/dom.js';
const ns = 'http://www.w3.org/2000/svg';
function svg(name, attrs = {}, text) {
  const n = document.createElementNS(ns, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}
export function schemaView(data, loadRows, loadLayout, workOn, extend) {
  const root = el('div', 'schema-work'),
    drawing = el('section', 'schema-drawing'),
    inspector = el('section', 'schema-inspector');
  const tools = el('div', 'sheet-head'),
    title = el('div');
  title.append(
    el('h2', '', data.declaredOnly ? 'Schema declarations' : 'Schema map'),
    el(
      'p',
      'subtle',
      data.engine +
        ' ' +
        data.version +
        ' · ' +
        data.tables.length +
        ' relations · ' +
        data.edges.length +
        ' foreign keys',
    ),
  );
  const zoom = el('div', 'zoom');
  if (data.declaredOnly)
    title.append(
      el('p', 'subtle', 'Read from the SQL files. Live data requires the matching database engine.'),
    );
  tools.append(title, zoom);
  drawing.append(tools);
  if (!data.tables.length) {
    drawing.append(
      el(
        'p',
        'sheet-empty',
        data.declaredOnly
          ? 'No literal table or view declarations were found in the supplied scripts.'
          : 'The database opened with no user tables or views.',
      ),
    );
    root.append(drawing);
    return root;
  }
  const find = el('label', 'studio-field', 'Find a relation'),
    search = el('input');
  search.type = 'search';
  search.placeholder = 'Table or view name';
  find.append(search);
  const select = el('select');
  select.setAttribute('aria-label', 'Selected relation');
  const canvas = el('div', 'schema-scroll');
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'region');
  canvas.setAttribute('aria-label', 'Scrollable schema diagram');
  const fields = el('div', 'schema-fields'),
    chosen = el('label', 'studio-field', 'Selected relation');
  chosen.append(select);
  find.hidden = data.tables.length <= 8;
  fields.append(find, chosen);
  const matches = el('p', 'subtle');
  matches.setAttribute('role', 'status');
  fields.append(matches);
  drawing.append(fields, canvas);
  root.append(drawing, inspector);
  let selected = data.tables[0].id,
    scale = null,
    revision = 0,
    page = 0,
    layout = data.layout,
    layoutVersion = 0,
    renderedScale = 1;
  const byId = new Map(data.tables.map((t) => [t.id, t]));
  const note = el('p', 'subtle diagram-key');
  inspector.tabIndex = -1;
  inspector.setAttribute('aria-label', 'Selected relation details');
  const jump = button(
    'Inspect selected relation',
    () => {
      inspector.focus({ preventScroll: true });
      inspector.scrollIntoView({ block: 'start' });
    },
    'quiet relation-jump',
  );
  const foot = el('div', 'map-footer');
  foot.append(note, jump);
  drawing.append(foot);
  function options() {
    const needle = search.value.trim().toLowerCase();
    select.replaceChildren();
    for (const t of data.tables.filter((t) =>
      (t.namespace ? t.namespace + '.' + t.name : t.name).toLowerCase().includes(needle),
    ))
      select.append(new Option((t.namespace ? t.namespace + '.' : '') + t.name, t.id));
    matches.textContent = needle && !select.options.length ? 'No matching tables or views.' : '';
    if ([...select.options].some((o) => o.value === selected)) select.value = selected;
  }
  async function selectNode(id, focus = false) {
    if (!byId.has(id)) return;
    selected = id;
    page = 0;
    options();
    void details();
    await updateLayout(focus);
  }
  async function updateLayout(focus = false) {
    const seq = ++layoutVersion;
    const available = canvas.clientWidth;
    if (!available) return;
    // Turn the graph when its natural horizontal width would make the names illegible.
    const direction =
      available < Math.min(900, Math.max(520, data.layout.width * 0.94)) ? 'DOWN' : 'RIGHT';
    if (layout.direction !== direction || (layout.partial && layout.focus !== selected)) {
      try {
        const next = await loadLayout(selected, direction);
        if (seq !== layoutVersion) return;
        layout = next;
      } catch (e) {
        note.textContent = e.message;
        return;
      }
    }
    draw();
    if (focus) canvas.querySelector('[aria-pressed="true"]')?.focus();
  }
  function draw() {
    const width = layout.width,
      height = layout.height;
    const factor = scale ?? Math.min(1.15, ((canvas.clientWidth || 740) - 4) / width);
    renderedScale = factor;
    const grid = svg('svg', {
      width: Math.ceil(width * factor),
      height: Math.ceil(height * factor),
      viewBox: '0 0 ' + width + ' ' + height,
      role: 'group',
      'aria-label': 'Declared foreign key relationships',
      'data-direction': layout.direction,
    });
    const defs = svg('defs');
    for (const [id, color] of [
      ['fk-arrow', '#7c8c83'],
      ['fk-selected', '#3858ad'],
    ]) {
      const marker = svg('marker', {
        id,
        viewBox: '0 0 7 7',
        markerWidth: 6,
        markerHeight: 6,
        refX: 6.5,
        refY: 3.5,
        orient: 'auto',
      });
      marker.append(svg('path', { d: 'M0 0 7 3.5 0 7Z', fill: color }));
      defs.append(marker);
    }
    grid.append(defs);
    for (const line of layout.routes) {
      const rel = data.edges[line.index],
        active = rel.from === selected || rel.to === selected;
      for (const points of line.sections)
        grid.append(
          svg('path', {
            d: points.map((p, i) => (i ? 'L' : 'M') + p.x + ' ' + p.y).join(' '),
            class: 'relation-edge' + (active ? ' active' : ''),
            'marker-end': 'url(#' + (active ? 'fk-selected' : 'fk-arrow') + ')',
          }),
        );
    }
    const measure = document.createElement('canvas').getContext('2d');
    if (measure) measure.font = '640 14px "Instrument Sans", sans-serif';
    function nodeLabel(name) {
      if (!measure || measure.measureText(name).width <= 127) return name;
      const letters = Array.from(name);
      let lo = 0,
        hi = letters.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (measure.measureText(letters.slice(0, mid).join('') + '…').width <= 127) lo = mid;
        else hi = mid - 1;
      }
      return letters.slice(0, lo).join('') + '…';
    }
    for (const n of layout.nodes) {
      const t = byId.get(n.id),
        on = t.id === selected;
      const g = svg('g', {
        transform: 'translate(' + n.x + ' ' + n.y + ')',
        role: 'button',
        tabindex: '0',
        'aria-label': t.name + ', ' + t.columns.length + ' columns',
        'aria-pressed': String(on),
        class: 'table-node' + (on ? ' selected' : ''),
      });
      g.append(
        svg('title', {}, t.name),
        svg('rect', { width: 172, height: 58, rx: 5 }),
        svg('path', { d: 'M13 16h13v11H13zM13 20h13M18 20v7', class: 'node-icon' }),
        svg('text', { x: 33, y: 26, class: 'node-name' }, nodeLabel(t.name)),
        svg(
          'text',
          { x: 13, y: 45, class: 'node-meta' },
          t.columns.length + ' columns' + (n.cycle ? ' · cycle' : ''),
        ),
      );
      g.onclick = () => void selectNode(t.id);
      g.onkeydown = (e) => {
        if (['Enter', ' '].includes(e.key)) {
          e.preventDefault();
          void selectNode(t.id, true);
        }
      };
      grid.append(g);
    }
    canvas.replaceChildren(grid);
    note.textContent =
      'Arrows point to referenced tables.' +
      (layout.partial
        ? ' Local view · ' +
          layout.hiddenTables +
          ' other relations and ' +
          layout.hiddenEdges +
          ' foreign keys outside this view.'
        : '');
  }
  let section = 'structure';
  async function details(focusTab = false) {
    const token = ++revision,
      t = byId.get(selected),
      edges = data.edges.filter((e) => e.from === selected || e.to === selected);
    jump.textContent = 'Inspect ' + t.name;
    const head = el('header', 'relation-head'),
      name = el('div', 'relation-name');
    const kind = t.kind.toLowerCase().includes('view') ? 'view' : 'table';
    name.append(
      el('h2', '', t.name),
      el(
        'p',
        'relation-type',
        [kind === 'view' ? 'View' : 'Table', t.namespace, data.engine].filter(Boolean).join(' · '),
      ),
    );
    head.append(name);
    if (workOn) head.append(button('Use ' + kind + ' in task', () => workOn(t.id), 'relation-task'));
    if (extend) {
      const add = button(
        'Add ' + kind + ' to request',
        () => extend.add(t.id, t.name),
        'text-act add-existing-item',
      );
      add.hidden = !extend.has();
      head.append(add);
    }
    const tabs = el('div', 'inspection-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Relation details');
    const panel = el('section', 'relation-panel');
    panel.id = 'relation-panel';
    panel.setAttribute('role', 'tabpanel');
    for (const [id, title] of [
      ['structure', 'Structure'],
      ...(data.declaredOnly ? [] : [['rows', 'Sample rows']]),
    ]) {
      const b = button(
        title,
        () => {
          if (section !== id) {
            section = id;
            void details(true);
          }
        },
        'inspection-tab',
      );
      b.id = 'relation-tab-' + id;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-controls', panel.id);
      b.setAttribute('aria-selected', String(section === id));
      b.tabIndex = section === id ? 0 : -1;
      b.onkeydown = (e) => {
        if (data.declaredOnly || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        section =
          e.key === 'Home'
            ? 'structure'
            : e.key === 'End'
              ? 'rows'
              : section === 'rows'
                ? 'structure'
                : 'rows';
        void details(true);
      };
      tabs.append(b);
    }
    panel.setAttribute('aria-labelledby', 'relation-tab-' + section);
    inspector.replaceChildren(head, tabs, panel);
    if (focusTab) tabs.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
    if (section === 'structure') {
      const cols = el('div', 'inspection-section'),
        title = el('div', 'inspection-heading');
      title.append(el('h3', '', 'Columns'), el('span', 'count-text', String(t.columns.length)));
      cols.append(title);
      const foreign = new Set(
        edges.filter((e) => e.from === t.id).flatMap((e) => e.columns.map((c) => c[0])),
      );
      const primary = t.columns.filter((c) => c.pk).length;
      const grid = table(
        ['Name', 'Type', 'Key'],
        t.columns.map((c) => {
          const keys = el('span', 'field-keys');
          if (c.pk) keys.append(el('span', 'primary-key', primary > 1 ? 'Primary ' + c.pk : 'Primary'));
          if (foreign.has(c.name)) keys.append(el('span', 'foreign-key', 'Foreign'));
          return [
            el('code', 'field-name', c.name),
            el('span', 'field-type', c.type || 'Untyped'),
            keys,
          ];
        }),
      );
      grid.classList.add('fields-table');
      cols.append(grid);
      panel.append(cols);
      const relationships = el('section', 'inspection-section'),
        title2 = el('div', 'inspection-heading');
      title2.append(el('h3', '', 'Relationships'), el('span', 'count-text', String(edges.length)));
      relationships.append(title2);
      for (const [label, group, out] of [
        ['References', edges.filter((e) => e.from === t.id), true],
        ['Referenced by', edges.filter((e) => e.to === t.id), false],
      ]) {
        if (!group.length) continue;
        relationships.append(el('h4', 'relationship-direction', label));
        const list = el('ul', 'relationship-list');
        for (const e of group) {
          const other = out ? e.to : e.from,
            destination = byId.get(other);
          const row = el('li');
          const link = button(destination?.name ?? other, () => selectNode(other), 'related-name');
          const mapping = el(
            'code',
            'relationship-map',
            e.columns.map(([from, to]) => from + ' → ' + (to ?? 'primary key')).join(', '),
          );
          row.append(link, mapping);
          list.append(row);
        }
        relationships.append(list);
      }
      if (!edges.length) relationships.append(el('p', 'subtle', 'No declared foreign keys.'));
      panel.append(relationships);
      return;
    }
    const sample = el('div', 'row-sample'),
      caption = el('p', 'subtle', 'Loading rows…');
    caption.setAttribute('role', 'status');
    sample.append(caption);
    panel.append(sample);
    try {
      const item = await loadRows(t.id, page);
      if (token !== revision) return;
      caption.textContent = item.rows.length
        ? 'Rows ' + (page + 1) + '–' + (page + item.rows.length)
        : 'No rows in this relation.';
      if (item.rows.length)
        sample.append(
          table(
            item.columns,
            item.rows.map((row) => row.map((v) => (v === null ? el('em', 'null-cell', 'NULL') : v))),
          ),
        );
      const pages = el('div', 'page-actions');
      if (page)
        pages.append(
          button('Previous rows', () => {
            page = Math.max(0, page - 25);
            void details(true);
          }),
        );
      if (item.more)
        pages.append(
          button('Next rows', () => {
            page += 25;
            void details(true);
          }),
        );
      if (pages.childNodes.length) sample.append(pages);
    } catch (e) {
      if (token === revision) {
        caption.textContent = e.message;
        sample.append(button('Retry rows', () => void details(true), 'quiet'));
      }
    }
  }
  zoom.append(
    button(
      '−',
      () => {
        scale = Math.max(0.2, renderedScale - 0.25);
        draw();
      },
      'quiet',
    ),
    button(
      '+',
      () => {
        scale = Math.min(2, renderedScale + 0.25);
        draw();
      },
      'quiet',
    ),
    button(
      'Fit',
      () => {
        scale = null;
        draw();
      },
      'quiet',
    ),
  );
  zoom.children[0].setAttribute('aria-label', 'Zoom out');
  zoom.children[1].setAttribute('aria-label', 'Zoom in');
  search.oninput = options;
  search.onkeydown = (e) => {
    if (e.key === 'Enter' && select.options.length) selectNode(select.value);
  };
  select.onchange = () => selectNode(select.value);
  options();
  draw();
  let previousWidth = 0;
  const watch = new ResizeObserver(() => {
    if (!root.isConnected) {
      watch.disconnect();
      return;
    }
    const width = canvas.clientWidth;
    if (previousWidth !== width) {
      previousWidth = width;
      if (width) void updateLayout();
    }
  });
  watch.observe(canvas);
  void details();
  return root;
}
