import { sourceReader, visibleSourceRow } from './source-reader.js';
import { el, button, glyph } from '/dom.js';
import { baseName, folderOf, fileType, projectTree } from './source-library.js';
import { mediaViewer } from './media-viewer.js';
import { fileAttachment, mediaUrl } from './file-visual.js';
import { openStyleFile } from './project-inspection.js';

const size = (n) =>
  n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';
const describe = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
function action(label, icon, fn, cls = 'library-action') {
  const b = button(label, fn, cls);
  b.prepend(glyph(icon));
  return b;
}
export function sourceExplorer({
  host,
  project,
  entry,
  request,
  desktop,
  existing,
  commit,
  reference,
  choose,
}) {
  const life = new AbortController();
  const valid = () => shell.isConnected && !life.signal.aborted;
  let cursor = -1,
    revision = 0,
    documentTurn = 0,
    currentSource,
    tree,
    committing = false,
    wrap = true,
    committed = '',
    history = [];
  const cache = new Map(),
    selection = new Map(),
    failures = new Map();
  const header = el('header', 'library-header'),
    heading = el('div'),
    status = el('p', 'library-status'),
    shell = el('div', 'source-explorer library-workspace'),
    sidebar = el('aside', 'source-index library-index'),
    main = el('section', 'source-document library-document');
  heading.append(
    el('h2', '', 'Source files'),
    el('p', 'subtle', describe(project.files, 'file') + ' in ' + project.name),
  );
  header.append(heading);
  status.setAttribute('role', 'status');
  sidebar.setAttribute('aria-label', 'File browser');
  main.setAttribute('aria-label', 'Selected source file');
  const bar = el('div', 'library-toolbar'),
    nav = el('div', 'library-history'),
    crumbs = el('nav', 'library-breadcrumbs'),
    body = el('div', 'library-body'),
    basket = el('div', 'library-basket'),
    basketItems = el('div', 'library-attached');
  nav.setAttribute('aria-label', 'File navigation');
  crumbs.setAttribute('aria-label', 'Source folder');
  const back = action('Back', 'next', () => move(-1)),
    forward = action('Forward', 'next', () => move(1)),
    up = action('Up one folder', 'up', () =>
      navigate({
        dir: state().file ? folderOf(state().file) : folderOf(state().dir),
        file: null,
        line: 1,
        query: '',
      }),
    );
  back.classList.add('history-back');
  nav.append(back, forward, up);
  bar.append(nav, crumbs);
  main.append(bar, body);
  shell.append(sidebar, main);
  host.replaceChildren(header, shell, status);
  const done = action('Use files', 'next', () => void submit(), 'primary library-confirm'),
    clear = button(
      'Clear',
      () => {
        selection.clear();
        failures.clear();
        paintSelection();
      },
      'text-act',
    );
  const trayName = el('strong', '', 'Files for your request'),
    basketTop = el('div', 'library-basket-title');
  basketTop.append(trayName, clear);
  basket.append(basketTop, basketItems, done);
  if (desktop) sidebar.append(basket);
  const api = (name, args = {}) => request(name, { project: project.id, ...args });
  tree = projectTree({
    host: sidebar,
    project,
    request: (args) => api('files', { entry, ...args }),
    navigate,
    current: state,
    attach: toggle,
    chosen: () => selection,
    desktop,
    valid,
    onPage: (dir, page) => {
      const s = state();
      if (!s.file && dir === s.dir) folderView(s, page);
    },
  });
  if (desktop) sidebar.append(basket);
  const blank = { dir: '', file: null, line: 1, query: '' };
  function state() {
    return history[cursor] ?? blank;
  }
  function rememberScroll() {
    const s = history[cursor];
    if (s) {
      const block = body.querySelector('.numbered-source'),
        row = visibleSourceRow(block);
      if (row) {
        s.topLine = Number(row.dataset.line);
        s.offset = row.getBoundingClientRect().top - block.getBoundingClientRect().top;
      }
      s.scroll = block?.scrollTop ?? 0;
      s.treeScroll = sidebar.querySelector('.library-tree').scrollTop;
    }
  }
  function where() {
    const s = state();
    back.disabled = cursor <= 0;
    forward.disabled = cursor >= history.length - 1;
    up.disabled = !s.file && !s.dir;
    crumbs.replaceChildren();
    const parts = s.dir ? s.dir.split('/') : [],
      steps = [
        { name: project.name, path: '' },
        ...parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') })),
      ];
    for (const [i, p] of steps.entries()) {
      if (i) crumbs.append(el('span', 'library-sep', '/'));
      const item = button(
        p.name,
        () => navigate({ dir: p.path, file: null, query: '', line: 1 }),
        'library-crumb',
      );
      if (!i) item.prepend(glyph('folder'));
      item.setAttribute('aria-label', i ? 'Open folder ' + p.name : 'Project root');
      if (!s.file && p.path === s.dir) item.setAttribute('aria-current', 'location');
      crumbs.append(item);
    }
    if (s.file) {
      const here = el('span', 'library-current-name', baseName(s.file));
      here.setAttribute('aria-current', 'page');
      crumbs.append(el('span', 'library-sep', '/'), here);
    }
  }
  function move(delta) {
    if (committing) return;
    const next = cursor + delta;
    if (next < 0 || next >= history.length) return;
    rememberScroll();
    cursor = next;
    void show({ restore: true });
  }
  function navigate(next, opts = {}) {
    if (!valid() || committing) return;
    rememberScroll();
    const s = { ...blank, ...next };
    const prev = state(),
      same =
        prev.file === s.file &&
        prev.dir === s.dir &&
        prev.query === s.query &&
        prev.line === s.line &&
        prev.column === s.column &&
        prev.textMode === s.textMode;
    if (cursor < 0 || !same) {
      if (opts.replace || (opts.search && prev.query)) {
        history[cursor < 0 ? ++cursor : cursor] = s;
        history.splice(cursor + 1);
      } else {
        history.splice(cursor + 1);
        history.push(s);
        if (history.length > 80) history.shift();
        cursor = history.length - 1;
      }
    }
    return show(opts);
  }
  function toggle(file) {
    if (!desktop || committing) return;
    if (selection.has(file)) {
      selection.delete(file);
      failures.delete(file);
    } else {
      const here = state(),
        hash = cache.get(file)?.hash;
      selection.set(file, {
        kind: 'file',
        file,
        ...(file === here.file &&
          hash &&
          (here.line > 1 || here.column) && {
            captureHash: hash,
            line: here.line,
            column: here.column,
          }),
      });
    }
    status.textContent = '';
    paintSelection();
  }
  function paintSelection() {
    if (!desktop) return;
    tree?.paint();
    const file = state().file,
      b = body.querySelector('.library-attach');
    if (b) {
      const added = selection.has(file);
      b.replaceChildren(
        glyph(added ? 'check' : 'pin'),
        document.createTextNode(added ? 'File added' : 'Add file to request'),
      );
      b.setAttribute('aria-pressed', String(added));
      b.disabled = committing;
    }
    const removing = !selection.size && existing().some((i) => i.selection.kind === 'file');
    basket.hidden = !selection.size && !removing;
    clear.disabled = committing || !selection.size;
    done.disabled = committing;
    done.textContent = committing
      ? 'Preparing files…'
      : removing
        ? 'Remove files from request'
        : 'Use ' + describe(selection.size, 'file');
    done.append(glyph('next'));
    basketItems.replaceChildren();
    for (const f of selection.keys()) {
      const row = button(baseName(f), () => toggle(f), 'library-chip');
      row.append(el('span', '', '×'));
      row.setAttribute('aria-label', 'Remove ' + f);
      row.title = f;
      row.disabled = committing;
      basketItems.append(row);
    }
  }
  function sync() {
    if (!desktop) return;
    const files = existing()
      .filter((i) => i.selection.kind === 'file')
      .map((i) => i.selection);
    const key = JSON.stringify(files);
    if (key === committed) return;
    committed = key;
    selection.clear();
    for (const s of files) selection.set(s.file, s);
    paintSelection();
  }
  async function submit() {
    if (committing || (!selection.size && !existing().some((i) => i.selection.kind === 'file'))) return;
    committing = true;
    paintSelection();
    const items = [];
    try {
      for (const [file, saved] of selection) {
        const src = cache.get(file) ?? (await api('source', { file, line: 1, view: 'reader' }));
        if (!valid()) return;
        if (src.media) status.textContent = 'Preparing ' + baseName(file) + '…';
        const { selection: sel, issue } = await fileAttachment({
          project: project.id,
          file,
          src,
          previous: saved,
          register: reference,
          signal: life.signal,
        });
        if (!valid()) return;
        if (issue) failures.set(file, issue);
        else failures.delete(file);
        selection.set(file, sel);
        items.push({
          selection: sel,
          label: baseName(file),
          evidence: src.media
            ? sel.visualId
              ? 'visualFile'
              : 'fileReference'
            : src.referenceOnly
              ? 'fileReference'
              : 'wholeFile',
        });
      }
      const others = existing().filter((i) => i.selection.kind !== 'file');
      await commit(
        [...others, ...items],
        failures.size
          ? 'Attached file references for ' +
              [...failures.keys()].map(baseName).join(', ') +
              '. A visual preview was unavailable.'
          : '',
      );
    } catch (e) {
      if (valid()) status.textContent = e.message;
    } finally {
      committing = false;
      if (valid()) paintSelection();
    }
  }
  function replaceBody(...nodes) {
    const videos = [...body.querySelectorAll('video')];
    body.replaceChildren(...nodes);
    for (const video of videos) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
  }
  function open(file, line = 1, focus = false, textMode = false, column) {
    return navigate(
      { file, line, dir: folderOf(file), textMode, column, query: '' },
      { focusLine: focus },
    );
  }
  function folderView(s, page) {
    const fragment = el('section', 'library-directory'),
      head = el('header', 'library-doc-head'),
      copy = el('div');
    copy.append(
      el('small', 'library-type', 'Folder'),
      el('h3', '', s.dir ? baseName(s.dir) : project.name),
    );
    head.append(glyph('folder'), copy);
    if (page)
      head.append(
        el(
          'span',
          'library-meta',
          describe(page.folders, 'folder') + ' · ' + describe(page.total - page.folders, 'file'),
        ),
      );
    fragment.append(head);
    const list = el('div', 'directory-contents');
    list.setAttribute('aria-label', 'Folder contents');
    for (const item of page?.entries ?? []) {
      const isDir = item.count !== undefined,
        f = item.path,
        b = button(
          '',
          () => navigate(isDir ? { dir: f, file: null } : { dir: folderOf(f), file: f }),
          'directory-item',
        );
      b.append(
        glyph(isDir ? 'folder' : fileType(f)[1]),
        el('strong', '', baseName(f)),
        el('small', '', isDir ? describe(item.count, 'file') : fileType(f)[0]),
        glyph('next'),
      );
      list.append(b);
    }
    if (!page?.total) list.append(el('p', 'subtle', 'This folder has no captured files.'));
    fragment.append(list);
    if (page && (page.offset || page.offset + page.entries.length < page.total)) {
      const pager = el('div', 'reader-footer source-controls');
      if (page.offset)
        pager.append(
          button(
            'Previous entries',
            () => void tree.pageAt(s.dir, Math.max(0, page.offset - 100)),
            'reader-button',
          ),
        );
      pager.append(
        el(
          'span',
          '',
          String(page.offset + 1) + '–' + (page.offset + page.entries.length) + ' of ' + page.total,
        ),
      );
      if (page.offset + page.entries.length < page.total)
        pager.append(
          button(
            'Next entries',
            () => void tree.pageAt(s.dir, page.offset + page.entries.length),
            'reader-button',
          ),
        );
      fragment.append(pager);
    }
    replaceBody(fragment);
  }
  async function show(opts = {}) {
    const ticket = ++revision,
      s = state(),
      doc = ++documentTurn;
    where();
    status.textContent = '';
    const treeLoad = tree.show(s, opts).catch((e) => {
      if (valid() && ticket === revision) status.textContent = e.message;
    });
    if (!s.file) {
      for (const v of body.querySelectorAll('video')) v.pause();
      currentSource = undefined;
      const page = await treeLoad;
      if (valid() && ticket === revision) folderView(s, page ?? tree.page(s.dir));
      return;
    }
    if (!currentSource || currentSource.file !== s.file)
      replaceBody(el('p', 'library-loading', 'Opening ' + baseName(s.file) + '…'));
    try {
      const src = await api('source', {
        file: s.file,
        line: opts.restore && !s.column ? (s.topLine ?? s.line) : s.line,
        view: s.textMode || s.column != null || s.line > 1 ? 'text' : 'reader',
        column: s.column,
      });
      if (!valid() || doc !== documentTurn) return;
      for (const v of body.querySelectorAll('video')) v.pause();
      currentSource = src;
      if (cache.size >= 20 && !cache.has(s.file)) cache.delete(cache.keys().next().value);
      cache.set(s.file, { hash: src.hash, media: src.media, referenceOnly: src.referenceOnly });
      renderFile(s, src, opts);
      await treeLoad;
      if (opts.restore && valid() && ticket === revision)
        sidebar.querySelector('.library-tree').scrollTop = s.treeScroll ?? 0;
    } catch (e) {
      if (valid() && doc === documentTurn) {
        replaceBody(el('p', 'library-loading', e.message));
        if (s.line > 1) body.append(button('Open at line 1', () => open(s.file), 'quiet'));
      }
    }
  }
  function renderFile(s, src, opts) {
    const file = s.file,
      [type, icon] = fileType(file),
      head = el('header', 'source-document-head library-doc-head'),
      copy = el('div', 'library-doc-title');
    copy.append(
      el('small', 'library-type', type),
      el('h3', '', baseName(file)),
      el(
        'small',
        'library-meta',
        [
          src.total != null ? describe(src.total, 'line') : null,
          src.focus ? 'Line ' + s.line + ', column ' + src.focus.column : null,
          size(src.bytes ?? src.media?.bytes ?? 0),
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    head.append(glyph(icon), copy);
    const tools = el('div', 'library-doc-actions');
    if (desktop)
      tools.append(action('Add file to request', 'pin', () => toggle(file), 'quiet library-attach'));
    if (/\.css$/i.test(file))
      tools.append(
        button(
          'Colors and rules',
          () => openStyleFile(body, file, () => api('styles', { file }), open, desktop ? choose : null),
          'text-act',
        ),
      );
    if (/\.svg$/i.test(file))
      tools.append(
        button(
          src.media ? 'Read SVG source' : 'View image',
          () => navigate({ ...s, textMode: !!src.media }),
          'text-act',
        ),
      );
    head.append(tools);
    replaceBody(head);
    if (src.media) {
      body.append(mediaViewer(file, src.media, mediaUrl(project.id, file, src.media.hash)));
      paintSelection();
      return;
    }
    if (src.referenceOnly) {
      body.append(
        el(
          'p',
          'library-loading',
          'This file can be attached as a project reference. A text preview is unavailable.',
        ),
      );
      paintSelection();
      return;
    }
    const turn = documentTurn;
    sourceReader({
      src,
      file,
      s,
      body,
      opts,
      wrap,
      onWrap: (v) => {
        wrap = v;
      },
      api,
      navigate,
      valid: () => valid() && documentTurn === turn,
    });
    paintSelection();
  }
  sync();
  // A deep link may arrive before the initial directory request finishes.
  const initial = revision;
  void api('files', { dir: '', entry })
    .then((page) => {
      if (valid() && revision === initial)
        navigate(
          page.preferred
            ? { file: page.preferred, dir: folderOf(page.preferred), line: 1 }
            : { dir: '', file: null },
        );
    })
    .catch((e) => {
      if (valid()) status.textContent = e.message;
    });
  return {
    open,
    sync,
    get busy() {
      return committing;
    },
    saved: () => ({ history: history.map((s) => ({ ...s })), cursor, files: [...selection] }),
    restore(saved) {
      if (!saved?.history.length) return;
      history = saved.history;
      cursor = saved.cursor;
      selection.clear();
      for (const [f, s] of saved.files) selection.set(f, s);
      paintSelection();
      void show({ restore: true });
    },
    dispose() {
      life.abort();
      revision++;
      documentTurn++;
      tree.dispose();
      cache.clear();
      replaceBody();
    },
  };
}
