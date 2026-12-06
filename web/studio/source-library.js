import { el, button, glyph } from '/dom.js';
export const baseName = (file) => file.split('/').at(-1);
export const folderOf = (file) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
export function fileType(file) {
  const ext = (/\.([^.\/]+)$/.exec(file)?.[1] ?? '').toLowerCase();
  if (/^(?:html?|xhtml|vue|svelte|astro)$/.test(ext)) return ['Web page', 'preview'];
  if (/^(?:css|scss|sass|less)$/.test(ext)) return ['Stylesheet', 'layers'];
  if (/^(?:png|apng|jpe?g|jpe|jfif|webp|avif|svg|bmp|ico|gif|tiff?|heic|heif|jxl)$/.test(ext))
    return ['Image', 'image'];
  if (/^(?:webm|mp4|m4v|mkv|mov|ogv|ogg|avi|mpe?g|3gp2?|m2ts|wmv)$/.test(ext))
    return ['Video', 'preview'];
  if (/^(?:sql|sqlite3?|db|duckdb)$/.test(ext)) return ['Database', 'database'];
  if (/^(?:json|toml|ya?ml|xml|ini|cfg)$/.test(ext)) return ['Configuration', 'layers'];
  if (/^(?:md|mdx|rst|txt|pdf)$/.test(ext)) return ['Document', 'file'];
  const language = {
    js: 'JavaScript',
    jsx: 'React · JavaScript',
    ts: 'TypeScript',
    tsx: 'React · TypeScript',
    py: 'Python',
    php: 'PHP',
    rs: 'Rust',
    go: 'Go',
    java: 'Java',
    cs: 'C#',
    c: 'C',
    cpp: 'C++',
    cc: 'C++',
    rb: 'Ruby',
    kt: 'Kotlin',
  };
  return [language[ext] ?? (ext ? ext.toUpperCase() + ' file' : 'File'), 'file'];
}
export function projectTree({
  host,
  project,
  request,
  navigate,
  current,
  attach,
  chosen,
  desktop,
  valid,
  onPage,
}) {
  const tree = el('div', 'library-tree'),
    heading = el('div', 'library-index-heading'),
    input = el('input'),
    label = el('label', '', 'Find a file'),
    status = el('p', 'library-list-status');
  tree.setAttribute('role', 'tree');
  tree.setAttribute('aria-label', 'Project files');
  if (desktop) tree.setAttribute('aria-multiselectable', 'true');
  input.id = 'filter-source';
  input.type = 'search';
  input.placeholder = 'Search files and paths';
  label.htmlFor = input.id;
  status.setAttribute('role', 'status');
  heading.append(label, input);
  host.append(heading, status, tree);
  const cache = new Map(),
    expanded = new Set(['']);
  let serial = 0,
    active = '',
    queryResult,
    findTimer,
    term = '',
    typeAhead = '',
    lastTyped = 0;
  function fetchPage(dir, q = '', offset = 0, reveal = '') {
    return request({ dir, q, offset, reveal });
  }
  function storePage(dir, data) {
    cache.delete(dir);
    cache.set(dir, data);
    if (cache.size > 64) {
      const inactive = [...cache.keys()].find((key) => !expanded.has(key));
      if (inactive !== undefined) cache.delete(inactive);
    }
  }
  function expand(dir) {
    expanded.delete(dir);
    expanded.add(dir);
    if (expanded.size > 40) {
      const old = [...expanded].find((k) => k && k !== dir && !dir.startsWith(k + '/'));
      if (old) for (const k of expanded) if (k === old || k.startsWith(old + '/')) expanded.delete(k);
    }
  }
  async function pageAt(dir, start) {
    const turn = ++serial;
    try {
      const data = await fetchPage(dir, term, start);
      if (turn !== serial || !valid()) return;
      if (term) queryResult = data;
      else storePage(dir, data);
      active = data.entries[0]?.path ?? dir;
      paint(true);
      if (!term) onPage(dir, data);
    } catch (e) {
      if (turn === serial && valid()) status.textContent = e.message;
    }
  }
  async function ancestors(file, folder, turn) {
    const parts = (folder ? file : folderOf(file)).split('/').filter(Boolean);
    let dir = '';
    for (const next of [...parts, ...(!folder && file ? [baseName(file)] : [])]) {
      const child = dir ? dir + '/' + next : next;
      expand(dir);
      if (!cache.get(dir)?.entries.some((e) => e.path === child)) {
        const data = await fetchPage(dir, '', 0, file);
        if (turn !== serial || !valid()) return;
        storePage(dir, data);
      }
      dir = child;
    }
  }
  function selectActive(path, focus = false) {
    const rows = [...tree.querySelectorAll('[role=treeitem]')];
    const node = rows.find((n) => n.dataset.path === path) ?? rows[0];
    for (const row of rows) row.tabIndex = row === node ? 0 : -1;
    if (node) {
      active = node.dataset.path;
      if (focus) node.focus({ preventScroll: true });
    }
  }
  function paint(focus = false) {
    if (!valid()) return;
    const sel = current(),
      q = !!term;
    const restoreFocus = focus || tree.contains(document.activeElement),
      scroll = tree.scrollTop;
    tree.replaceChildren();
    const attachable = chosen();
    function node(item, level, parent, position, total) {
      const folder = item.count !== undefined,
        root = item.path === '' && folder;
      const row = el('div', 'library-node' + (folder ? ' library-folder' : ' library-file'));
      const name = root ? project.name : baseName(item.path);
      row.dataset.path = item.path;
      row.dataset.folder = String(folder);
      row.tabIndex = -1;
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-label', root ? project.name : folder ? 'Open folder ' + name : item.path);
      row.title = item.path || project.name;
      row.setAttribute('aria-level', level);
      row.setAttribute('aria-posinset', position);
      row.setAttribute('aria-setsize', total);
      if (folder) row.setAttribute('aria-expanded', String(expanded.has(item.path)));
      if (!folder && desktop) {
        row.setAttribute('aria-checked', String(attachable.has(item.path)));
        row.setAttribute('aria-keyshortcuts', 'Space');
      }
      if ((folder && !sel.file && item.path === sel.dir) || (!folder && item.path === sel.file))
        row.setAttribute('aria-current', 'location');
      const face = el('div', 'library-face');
      const arrow = el('span', 'library-arrow');
      if (folder) arrow.append(glyph(expanded.has(item.path) ? 'chevron' : 'chevron'));
      arrow.setAttribute('aria-hidden', 'true');
      const icon = glyph(folder ? 'folder' : fileType(item.path)[1]),
        words = el('span', 'library-name');
      words.append(el('span', '', name));
      if (q && !folder && folderOf(item.path)) words.append(el('small', '', folderOf(item.path)));
      face.append(arrow, icon, words);
      if (folder) {
        const counter = el(
          'small',
          'library-folder-count',
          item.count + (item.count === 1 ? ' file' : ' files'),
        );
        row.setAttribute('aria-description', counter.textContent + ' in this folder');
        counter.title = item.count + ' files in this folder';
        face.append(counter);
      } else if (desktop) {
        const mark = el('span', 'library-file-toggle');
        mark.setAttribute('aria-hidden', 'true');
        mark.title = (attachable.has(item.path) ? 'Remove from' : 'Add to') + ' request';
        mark.append(glyph(attachable.has(item.path) ? 'check' : 'pin'));
        mark.onclick = (e) => {
          e.stopPropagation();
          active = item.path;
          attach(item.path);
        };
        face.append(mark);
      }
      face.onclick = () => {
        active = item.path;
        if (folder) void toggle(item.path);
        else navigate({ file: item.path, dir: folderOf(item.path), query: term, line: 1 });
      };
      row.onfocus = (e) => {
        if (e.target === row) selectActive(item.path);
      };
      row.append(face);
      parent.append(row);
      if (folder && expanded.has(item.path) && !q) {
        const page = cache.get(item.path);
        if (page) {
          const group = el('div', 'library-children');
          group.setAttribute('role', 'group');
          row.append(group);
          for (const [i, entry] of page.entries.entries())
            node(entry, level + 1, group, page.offset + i + 1, page.total);
          paging(group, page, item.path, level + 1);
        }
      }
      return row;
    }
    function paging(parent, page, dir, level) {
      function add(start, title) {
        const row = el('div', 'library-page', title);
        row.tabIndex = -1;
        row.dataset.path = ':' + dir + ':' + start;
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-level', level);
        row.setAttribute('aria-label', title);
        row.onclick = () => void pageAt(dir, start);
        parent.append(row);
      }
      if (page.offset) add(Math.max(0, page.offset - 100), 'Previous files and folders');
      if (page.offset + page.entries.length < page.total)
        add(page.offset + page.entries.length, 'More files and folders');
    }
    if (q && queryResult) {
      const page = queryResult;
      for (const [i, item] of page.entries.entries())
        node(item, 1, tree, page.offset + i + 1, page.total);
      paging(tree, page, '', 1);
    } else if (!q) node({ path: '', count: project.files }, 1, tree, 1, 1);
    status.textContent = q ? (queryResult?.total ?? 0) + ' matching files' : '';
    tree.scrollTop = scroll;
    selectActive(active || sel.file || sel.dir, restoreFocus);
  }
  async function toggle(dir) {
    if (!term && expanded.has(dir)) {
      for (const p of expanded)
        if (p === dir || (dir ? p.startsWith(dir + '/') : true)) expanded.delete(p);
      navigate(
        { dir: folderOf(dir), line: 1, file: null, query: '' },
        { collapse: dir, focusTree: true },
      );
    } else {
      expand(dir);
      navigate({ dir, file: null, line: 1, query: '' }, { focusTree: true });
    }
  }
  async function show(s, options = {}) {
    const turn = ++serial;
    clearTimeout(findTimer);
    term = s.query ?? '';
    input.value = term;
    if (term) {
      const result = await fetchPage('', term, 0);
      if (turn !== serial || !valid()) return;
      queryResult = result;
    } else {
      await ancestors(s.file ?? s.dir, !s.file, turn);
      if (turn !== serial || !valid()) return;
      if (options.collapse === undefined) expand(s.dir);
      if (!cache.has(s.dir)) {
        const data = await fetchPage(s.dir, '', 0, s.file ?? '');
        if (turn !== serial || !valid()) return;
        storePage(s.dir, data);
      }
      if (turn !== serial || !valid()) return;
      queryResult = null;
    }
    active = options.collapse ?? s.file ?? s.dir;
    paint(options.focusTree);
    return cache.get(s.dir);
  }
  input.oninput = () => {
    clearTimeout(findTimer);
    const q = input.value.trim();
    findTimer = setTimeout(() => {
      if (valid()) navigate({ ...current(), query: q }, { search: true });
    }, 100);
  };
  input.onkeydown = (e) => {
    if (e.key === 'Escape') {
      clearTimeout(findTimer);
      input.value = '';
      navigate({ ...current(), query: '' });
      input.focus();
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectActive(active, true);
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const f = queryResult?.entries?.[0];
      if (term === input.value.trim() && f)
        navigate({ file: f.path, dir: folderOf(f.path), line: 1, query: term });
    }
  };
  tree.onkeydown = (e) => {
    const row = e.target.closest('[role=treeitem]');
    if (!row) return;
    const nodes = [...tree.querySelectorAll('[role=treeitem]')],
      i = nodes.indexOf(row),
      p = row.dataset.path,
      folder = row.dataset.folder === 'true';
    let dest;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown')
      dest = nodes[Math.max(0, Math.min(nodes.length - 1, i + (e.key === 'ArrowUp' ? -1 : 1)))];
    else if (e.key === 'Home' || e.key === 'End') dest = nodes[e.key === 'Home' ? 0 : nodes.length - 1];
    else if (e.key === 'ArrowRight') {
      if (folder && !expanded.has(p)) {
        e.preventDefault();
        void toggle(p);
        return;
      }
      if (folder) dest = row.querySelector('[role=group] > [role=treeitem]');
    } else if (e.key === 'ArrowLeft') {
      if (folder && expanded.has(p)) {
        e.preventDefault();
        void toggle(p);
        return;
      }
      dest = row.parentElement.closest('[role=treeitem]');
    } else if (e.key === ' ' && desktop && !folder && row.dataset.folder) {
      e.preventDefault();
      attach(p);
      return;
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      (row.querySelector(':scope > .library-face') ?? row).click();
      return;
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      typeAhead = (Date.now() - lastTyped < 700 ? typeAhead : '') + e.key.toLowerCase();
      lastTyped = Date.now();
      dest = [...nodes.slice(i + 1), ...nodes.slice(0, i + 1)].find((n) =>
        baseName(n.dataset.path).toLowerCase().startsWith(typeAhead),
      );
    } else return;
    e.preventDefault();
    if (dest) {
      selectActive(dest.dataset.path, true);
      dest.querySelector(':scope > .library-face')?.scrollIntoView({ block: 'nearest' });
    }
  };
  return {
    show,
    paint,
    pageAt,
    search: input,
    page: (dir) => cache.get(dir),
    dispose() {
      serial++;
      clearTimeout(findTimer);
      cache.clear();
    },
  };
}
