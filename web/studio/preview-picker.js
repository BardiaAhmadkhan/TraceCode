import { el, button, shortcut } from '/dom.js';

export function createPreviewPicker({ projectId, currentRun, resolve, commit, returnToDesk, release }) {
  let active = null,
    unlocking;
  // Keep the frame inert until its own picker releases its input handlers.
  // A document that unloads mid-handshake has already released those handlers.
  function disarm(p, released) {
    unlocking?.();
    const key = p.key;
    p.frame.inert = true;
    function settled() {
      if (unlocking !== settled) return;
      clearTimeout(timer);
      window.removeEventListener('message', received);
      p.frame.removeEventListener('load', settled);
      unlocking = null;
      p.frame.inert = p.wasInert;
      released?.();
    }
    function received(e) {
      if (
        e.source === p.frame.contentWindow &&
        e.origin === p.origin &&
        e.data?.type === 'tracecode.picker-stopped' &&
        e.data.key === key
      )
        settled();
    }
    const timer = setTimeout(settled, 1000);
    unlocking = settled;
    window.addEventListener('message', received);
    p.frame.addEventListener('load', settled);
    message(p, 'tracecode.picker-stop', { renderer: p.renderer });
  }
  function message(p, type, extra = {}) {
    p.frame.contentWindow?.postMessage({ type, key: p.key, ...extra }, p.origin);
  }
  function close(focus = false, back = false, retained = []) {
    const p = active;
    if (!p) return;
    active = null;
    void release?.(p.project, p.items, [...p.original, ...retained]);
    clearTimeout(p.timer);
    if (!p.browsing) disarm(p);
    delete p.frame.dataset.pickerConnecting;
    p.frame.removeEventListener('load', p.loaded);
    p.tray.remove();
    p.trigger.hidden = false;
    p.trigger.setAttribute('aria-pressed', 'false');
    if (back && p.fromDesk) returnToDesk();
    else if (focus) p.trigger.focus({ preventScroll: true });
  }
  function current(p) {
    return active === p && projectId() === p.project && currentRun() === p.run && p.frame.isConnected;
  }
  function sync(p, restore = true) {
    if (restore && p.ready && !p.browsing) {
      const ids = p.items
        .filter(
          (item) =>
            item.run === p.run &&
            item.elementKey &&
            (!item.documentId || item.documentId === p.documentId),
        )
        .map((item) => item.elementKey);
      const stamp = ids.join('/');
      if (p.sentIds !== stamp) {
        message(p, 'tracecode.selection', { ids });
        p.sentIds = stamp;
      }
    }
    const present = new Set(p.items);
    for (const [item, row] of p.rows)
      if (!present.has(item)) {
        row.remove();
        p.rows.delete(item);
      }
    for (const item of p.items) {
      let row = p.rows.get(item);
      if (!row) {
        row = el('li');
        const name = el('span', '', item.label);
        const remove = button(
          '×',
          () => {
            const index = p.items.indexOf(item);
            p.items.splice(index, 1);
            void release?.(p.project, [item], p.original);
            sync(p);
            (
              p.list.children[Math.min(index, p.items.length - 1)]?.querySelector('button') ?? p.cancel
            ).focus();
          },
          'pick-remove',
        );
        remove.setAttribute('aria-label', 'Remove ' + item.label);
        remove.dataset.pickKey = item.elementKey ?? item.pickId ?? JSON.stringify(item.selection);
        row.append(name, remove);
        row.append(el('small'));
        p.rows.set(item, row);
        p.list.append(row);
      }
      row.firstElementChild.textContent = item.label;
      row.querySelector('button').setAttribute('aria-label', 'Remove ' + item.label);
      const status = row.lastElementChild;
      status.textContent =
        item.error ||
        (!item.selection
          ? 'Finding source…'
          : item.absent
            ? 'Earlier in preview' + (item.location?.file ? ' · ' + item.location.file : '')
            : '');
      if (item.location?.file) row.title = item.location.file + ' · line ' + item.location.line;
      status.hidden = !status.textContent;
      row.classList.toggle('pick-error', !!item.error);
    }
    p.list.setAttribute('aria-hidden', String(!p.items.length));
    const count = p.items.length;
    p.title.textContent = count
      ? count + (count === 1 ? ' item in this selection' : ' items in this selection')
      : 'Choose items in the preview';
    p.done.disabled =
      !!p.switching || (!count && !p.original.length) || p.items.some((i) => !i.selection || i.error);
    p.done.textContent =
      !count && p.original.length
        ? 'Clear selection'
        : 'Use ' + count + (count === 1 ? ' item' : ' items');
    p.save.disabled = p.done.disabled;
    p.browse.disabled = !!p.switching;
    if (p.fallback) p.fallback.disabled = p.items.some((item) => !item.selection || item.error);
    p.browse.textContent = p.browsing ? 'Resume choosing' : 'Browse preview';
    p.browse.setAttribute('aria-pressed', String(p.browsing));
    p.tray.dataset.browsing = String(p.browsing);
    p.help.textContent = p.browsing
      ? 'Use links and controls normally. Resume choosing when you reach the next item.'
      : p.connectionIssue ||
        (!p.ready
          ? 'Connecting to the preview…'
          : count > 1
            ? 'These items will be saved together. Click an item again to remove it.'
            : 'Click a control to select it. Use Browse preview to move around.');
  }
  function accept(p, stay = false) {
    if (!current(p) || p.done.disabled) return;
    const items = p.items.slice();
    close(false, false, items);
    commit(items, true, p.fromDesk, p.original, stay);
    if (stay) p.trigger.focus({ preventScroll: true });
  }
  function start(frame, trigger, run, { fromDesk = false, renderer, browse, originalItems = [] } = {}) {
    close();
    unlocking?.();
    const tray = el('section', 'pick-tray'),
      text = el('div', 'pick-copy'),
      title = el('strong'),
      help = el('p'),
      list = el('ul', 'pick-list'),
      actions = el('div', 'pick-actions');
    tray.setAttribute('aria-label', 'Preview selection');
    title.setAttribute('role', 'status');
    list.setAttribute('aria-label', 'Selected items');
    const original = originalItems.slice();
    const p = {
      frame,
      wasInert: frame.inert,
      trigger,
      run: run.id,
      renderer,
      origin: run.preview,
      project: projectId(),
      key: crypto.randomUUID(),
      fromDesk,
      original,
      browsing: false,
      items: original.map((i) => ({ ...i })),
      rows: new Map(),
      title,
      help,
      list,
      tray,
    };
    active = p;
    p.cancel = button('Cancel selection', () => close(true, true), 'text-act');
    p.done = button('', () => accept(p), fromDesk ? 'primary' : 'quiet');
    p.done.title = 'Open these items in the coding desk (' + shortcut('Enter') + ')';
    p.save = button('Save and keep browsing', () => accept(p, true), fromDesk ? 'quiet' : 'primary');
    p.save.title = 'Attach this selection to your request and stay on this page';
    p.browse = button(
      'Browse preview',
      () => {
        if (p.browsing) {
          p.browsing = false;
          connect();
        } else {
          clearTimeout(p.timer);
          p.switching = true;
          sync(p, false);
          disarm(p, () => {
            if (!current(p)) return;
            p.switching = false;
            p.key = crypto.randomUUID();
            p.browsing = true;
            p.ready = false;
            delete p.frame.dataset.pickerConnecting;
            p.tray.removeAttribute('aria-busy');
            p.tray.dataset.ready = 'false';
            sync(p, false);
            p.frame.focus();
          });
        }
      },
      'text-act',
    );
    for (const name of ['save', 'done', 'cancel', 'browse']) p[name].dataset.pagePick = name;
    actions.append(...(fromDesk ? [p.done, p.save] : [p.save, p.done]), p.browse);
    if (browse) {
      const fallback = button(
        'Find by name',
        () => {
          const items = p.items.filter((i) => i.selection);
          close(false, false, items);
          browse(items, p.original);
        },
        'text-act',
      );
      p.fallback = fallback;
      actions.append(fallback);
    }
    actions.append(p.cancel);
    text.append(title, help);
    tray.append(text, actions, list);
    frame.before(tray);
    trigger.hidden = true;
    trigger.setAttribute('aria-pressed', 'true');
    function connect() {
      unlocking?.();
      p.key = crypto.randomUUID();
      p.connectionIssue = '';
      p.ready = false;
      frame.inert = true;
      frame.dataset.pickerConnecting = 'true';
      p.tray.dataset.ready = 'false';
      p.tray.setAttribute('aria-busy', 'true');
      p.cancel.focus({ preventScroll: true });
      clearTimeout(p.timer);
      p.timer = setTimeout(() => {
        if (!current(p)) return;
        p.tray.removeAttribute('aria-busy');
        p.connectionIssue =
          renderer === 'flet'
            ? 'The preview is still connecting. You can also find a control by name.'
            : 'Choosing is unavailable here. Browse to another page or save the items already selected.';
        sync(p, false);
      }, 4000);
      message(p, 'tracecode.picker', {
        renderer,
        multiple: true,
        ids: [],
      });
      sync(p);
    }
    p.loaded = () => {
      if (!current(p)) return;
      if (!p.browsing && !p.switching) connect();
    };
    frame.addEventListener('load', p.loaded);
    connect();
  }
  function receive(e) {
    const p = active,
      m = e.data;
    if (
      !p ||
      !current(p) ||
      e.source !== p.frame.contentWindow ||
      e.origin !== p.origin ||
      m?.key !== p.key
    )
      return false;
    if (m.type === 'tracecode.picker-ready') {
      if (p.browsing) return false;
      if (typeof m.documentId === 'string' && /^[a-f0-9-]{36}$/.test(m.documentId))
        p.documentId = m.documentId;
      for (const item of p.items) item.absent = !!(item.documentId && item.documentId !== p.documentId);
      p.ready = true;
      p.connectionIssue = '';
      p.sentIds = undefined;
      clearTimeout(p.timer);
      sync(p);
      const key = p.key;
      // The cross-process frame also needs its new hit-test geometry after
      // revealing the preview or changing the toolbar. Arm input after paint.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!current(p) || p.key !== key || p.browsing || p.switching) return;
          p.frame.inert = p.wasInert;
          delete p.frame.dataset.pickerConnecting;
          p.tray.removeAttribute('aria-busy');
          p.frame.focus();
          p.tray.dataset.ready = 'true';
        }),
      );
      return true;
    }
    if (p.browsing || (!p.ready && m.type !== 'tracecode.pick-cancelled')) return false;
    if (m.type === 'tracecode.pick-exit-keys') {
      (!p.done.disabled ? p.done : p.cancel).focus();
      return true;
    }
    if (m.type === 'tracecode.pick-focus' || m.type === 'tracecode.pick-help') {
      const text = m.type === 'tracecode.pick-focus' ? m.label : m.message;
      if (typeof text === 'string')
        p.help.textContent =
          (m.type === 'tracecode.pick-focus' ? 'Focused item · ' : '') + text.slice(0, 150);
      return true;
    }
    if (m.type === 'tracecode.pick-presence') {
      const missing = new Set(Array.isArray(m.missing) ? m.missing.slice(0, p.items.length) : []);
      for (const item of p.items)
        item.absent =
          !!item.elementKey &&
          (item.run !== p.run ||
            (item.documentId && item.documentId !== p.documentId) ||
            missing.has(item.elementKey));
      sync(p, false);
      return true;
    }
    if (m.type === 'tracecode.pick-cancelled') {
      close(true, true);
      return true;
    }
    if (m.type === 'tracecode.pick-finish') {
      accept(p);
      return true;
    }
    if (m.type !== 'tracecode.picked') return false;
    if (typeof m.id !== 'string' || !/^[a-f0-9-]{36}$/.test(m.id) || !m.src) return true;
    const already = p.items.find((i) => i.elementKey === m.id && i.run === p.run);
    if (already) {
      p.items.splice(p.items.indexOf(already), 1);
      void release?.(p.project, [already], p.original);
      sync(p);
      return true;
    }
    const item = {
      elementKey: m.id,
      documentId: p.documentId,
      run: p.run,
      label: String(m.src.label || 'Element').slice(0, 80),
    };
    p.items.push(item);
    sync(p);
    p.list.scrollLeft = p.list.scrollWidth;
    void resolve({ project: p.project, run: p.run, src: m.src })
      .then((hit) => {
        if (!current(p) || !p.items.includes(item)) {
          void release?.(p.project, [hit]);
          return;
        }
        Object.assign(item, {
          selection: hit.selection,
          pickId: hit.pickId,
          label: hit.label,
          location: hit.location,
          evidence: hit.evidence,
        });
        sync(p);
      })
      .catch((e) => {
        if (!current(p) || !p.items.includes(item)) return;
        item.error = e.message;
        sync(p);
        p.help.textContent = e.message;
      });
    return true;
  }
  document.addEventListener('keydown', (e) => {
    if (!active) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close(true, true);
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      accept(active);
    }
  });
  return {
    start,
    close,
    receive,
    get active() {
      return active;
    },
  };
}
