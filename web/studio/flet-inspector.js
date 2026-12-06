import { el, button } from '/dom.js';
const $ = (s) => document.querySelector(s);
export function createFletInspector({ current, commit, back, release }) {
  const dialog = $('#flet-inspector'),
    results = $('#flet-results'),
    search = $('#flet-search'),
    notice = $('#flet-status'),
    done = $('#flet-use'),
    stay = $('#flet-stay');
  let session = null,
    request = null;
  function load() {
    const r = session,
      c = current();
    if (!r || c.run !== r.run || !c.frame) return Promise.reject(Error('The running preview changed.'));
    if (request) request.end(null, Error('The control list was refreshed.'));
    return new Promise((resolve, reject) => {
      const key = crypto.randomUUID().replaceAll('-', '');
      const end = (data, error) => {
        clearTimeout(timer);
        if (request?.key === key) request = null;
        error ? reject(error) : resolve(data);
      };
      const timer = setTimeout(
        () =>
          end(
            null,
            Error(
              'The Python interface is still connecting. TraceCode will check again when its window appears.',
            ),
          ),
        5000,
      );
      request = { key, end };
      c.frame.contentWindow.postMessage({ type: 'tracecode.flet-list', request: key }, c.origin);
    });
  }
  function receive(e) {
    const c = current(),
      m = e.data;
    if (
      !session ||
      !request ||
      e.source !== c.frame?.contentWindow ||
      e.origin !== c.origin ||
      m?.type !== 'tracecode.flet-controls' ||
      m.request !== request.key
    )
      return false;
    if (m.unavailable || !Array.isArray(m.items))
      request.end(
        null,
        Error(
          'The Python interface is still connecting. TraceCode will check again when its window appears.',
        ),
      );
    else request.end(m);
    return true;
  }
  function makeItem(row, r) {
    return {
      label: row.label,
      run: r.run,
      ...(typeof row.elementKey === 'string' &&
        /^[a-f0-9-]{36}$/.test(row.elementKey) && { elementKey: row.elementKey }),
      location: { ...row.source, column: 1 },
      evidence: 'binding',
      selection: {
        kind: 'control',
        framework: 'Flet',
        view: r.view,
        id: row.id,
        label: row.label,
        source: row.source,
        handlers: row.handlers,
      },
    };
  }
  function stamp(item) {
    return JSON.stringify([item.selection.source, item.selection.handlers]);
  }
  function matches(item, row, session) {
    if (item.run !== session.run) return false;
    if (item.elementKey && row.elementKey) return item.elementKey === row.elementKey;
    return (
      item.selection.kind === 'control' &&
      item.selection.view === session.view &&
      item.selection.id === row.id &&
      stamp(item) === JSON.stringify([row.source, row.handlers])
    );
  }
  function close(cancel = false, retained = []) {
    if (!session) return;
    const r = session;
    session = null;
    void release?.(r.project, r.transferred, [...r.original, ...retained]);
    clearTimeout(r.retry);
    request?.end(null, Error('Control inspector closed.'));
    if (dialog.open) dialog.close();
    if (cancel && r.fromDesk) back();
    else if (cancel) r.trigger?.focus({ preventScroll: true });
  }
  async function use(items, keepBrowsing = false) {
    const r = session;
    if (!r || r.busy || (!items.length && !r.original.length)) return;
    r.busy = true;
    done.disabled = stay.disabled = true;
    try {
      if (current().run !== r.run) throw Error('The running preview changed.');
      const named = items.filter((item) => r.named.has(item));
      if (named.length) {
        const data = await load();
        if (session !== r) return;
        const live = new Map(data.items.map((row) => [row.id, row]));
        for (const item of named) {
          const v = item.selection,
            row = live.get(v.id);
          if (data.view !== v.view || !row || stamp(makeItem(row, r)) !== stamp(item))
            throw Error('A selected control changed. Refresh the list and select its current binding.');
        }
      }
      close(false, items);
      commit(items, true, r.fromDesk, r.original, keepBrowsing);
      if (keepBrowsing) r.trigger?.focus({ preventScroll: true });
    } catch (e) {
      if (session === r) notice.textContent = e.message;
    } finally {
      if (session === r) {
        r.busy = false;
        done.disabled = stay.disabled = !r.items.length && !r.original.length;
      }
    }
  }
  function paint() {
    const r = session;
    if (!r) return;
    const filter = search.value.trim().toLocaleLowerCase(),
      rows = r.rows.filter((v) =>
        [v.label, v.type, v.source.file, ...v.handlers.map((h) => h.symbol)]
          .join(' ')
          .toLocaleLowerCase()
          .includes(filter),
      );
    results.replaceChildren();
    for (const row of rows) {
      const item = makeItem(row, r),
        li = el('li'),
        selected = r.items.some((i) => matches(i, row, r));
      const choose = button(
        '',
        () => {
          if (r.busy) return;
          if (selected) r.items = r.items.filter((i) => !matches(i, row, r));
          else {
            r.items.push(item);
            r.named.add(item);
          }
          paint();
          results
            .querySelector('[data-uid="' + CSS.escape(row.id) + '"]')
            ?.focus({ preventScroll: true });
        },
        'flet-control',
      );
      choose.dataset.uid = row.id;
      choose.setAttribute('aria-label', row.label);
      choose.setAttribute('aria-pressed', String(selected));
      const label = el('span', 'control-label');
      label.append(el('strong', '', row.label), el('small', '', row.type));
      const src = el('span', 'control-location', row.source.file + ' · L' + row.source.line);
      if (selected) label.append(el('span', 'control-selected', 'Selected'));
      choose.append(label, src);
      li.append(choose);
      results.append(li);
    }
    notice.textContent = rows.length
      ? rows.length +
        (rows.length === 1 ? ' live control' : ' live controls') +
        (r.limited ? ' · first 512 shown' : '')
      : filter
        ? 'No controls match this search.'
        : 'This view has no visible application controls with verified Python bindings.';
    done.hidden = stay.hidden = false;
    done.disabled = stay.disabled = r.busy || (!r.items.length && !r.original.length);
    done.textContent =
      !r.items.length && r.original.length
        ? 'Clear selection'
        : 'Use ' + r.items.length + (r.items.length === 1 ? ' item' : ' items');
  }
  function awaitControls(r) {
    clearTimeout(r.retry);
    if (session === r && !r.rows.length)
      r.retry = setTimeout(() => {
        if (session === r && !r.busy) void refresh();
      }, 1500);
  }
  async function refresh() {
    const r = session;
    if (!r) return;
    notice.textContent = 'Reading controls from the running page…';
    try {
      const data = await load();
      if (session !== r) return;
      r.rows = data.items
        .filter(
          (i) =>
            typeof i?.id === 'string' &&
            typeof i.label === 'string' &&
            typeof i.source?.file === 'string' &&
            Array.isArray(i.handlers),
        )
        .slice(0, 512);
      r.view = data.view;
      r.limited = data.limited;
      paint();
      awaitControls(r);
    } catch (e) {
      if (session === r) {
        notice.textContent = e.message;
        awaitControls(r);
      }
    }
  }
  function open(trigger, { fromDesk = false, initialItems, originalItems } = {}) {
    close();
    const c = current();
    const original = originalItems ?? [];
    session = {
      project: c.project,
      transferred: initialItems ?? [],
      named: new WeakSet(),
      run: c.run,
      trigger,
      fromDesk,
      original,
      items: initialItems ?? original.slice(),
      rows: [],
      view: null,
      busy: false,
    };
    search.value = '';
    results.replaceChildren();
    done.hidden = stay.hidden = false;
    done.disabled = stay.disabled = true;
    dialog.showModal();
    search.focus();
    void refresh();
  }
  done.onclick = () => use(session?.items || []);
  stay.onclick = () => use(session?.items || [], true);
  $('#flet-refresh').onclick = refresh;
  $('#flet-close').onclick = () => close(true);
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close(true);
  });
  search.addEventListener('input', paint);
  return { open, receive, close };
}
