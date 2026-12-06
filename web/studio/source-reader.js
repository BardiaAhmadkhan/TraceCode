import { el, button, markedLine } from '/dom.js';
export function visibleSourceRow(block) {
  if (!block) return;
  const top = block.getBoundingClientRect().top;
  return [...block.children].find((row) => row.getBoundingClientRect().bottom > top);
}
export function sourceReader({ src, file, s, body, opts, wrap, onWrap, api, navigate, valid }) {
  const toolbar = el('div', 'reader-toolbar'),
    outline = el('select'),
    find = button(
      'Find in file',
      () => {
        searchBar.hidden = false;
        term.focus();
      },
      'reader-button',
    );
  if (src.outline?.length) {
    outline.setAttribute('aria-label', 'Jump to a section');
    outline.append(new Option('Jump to a section', ''));
    for (const item of src.outline)
      outline.append(new Option(item.label + ' · L' + item.line, String(item.line)));
    outline.onchange = () => {
      if (outline.value)
        void navigate({ ...s, line: Number(outline.value), column: undefined }, { focusLine: true });
    };
    toolbar.append(outline);
  }
  const wrapButton = button(
    'Wrap lines',
    () => {
      wrap = !wrap;
      onWrap(wrap);
      block.classList.toggle('read-wrap', wrap);
      wrapButton.setAttribute('aria-pressed', String(wrap));
    },
    'reader-button',
  );
  wrapButton.setAttribute('aria-pressed', String(wrap));
  toolbar.append(find, wrapButton);
  const searchBar = el('form', 'reader-find'),
    term = el('input'),
    searchStatus = el('span', 'reader-find-status');
  searchBar.hidden = !s.find;
  term.type = 'search';
  term.value = s.find ?? '';
  term.setAttribute('aria-label', 'Text to find in this file');
  term.placeholder = 'Text to find';
  searchStatus.setAttribute('role', 'status');
  searchStatus.textContent = s.found ?? '';
  let findRevision = 0;
  const findMatch = async (direction, repeat) => {
    const turn = ++findRevision;
    if (!term.value.trim()) return;
    const text = term.value.trim(),
      start = repeat && s.find === text ? s.line + direction : 1;
    try {
      const result = await api('source', {
        file,
        view: 'text',
        find: text,
        from: start < 1 ? src.total : Math.min(src.total + 1, start),
        direction,
      });
      if (!valid() || turn !== findRevision || term.value.trim() !== text) return;
      if (!result.match) {
        searchStatus.textContent = 'No matching lines';
        return;
      }
      const { line, column } = result.match;
      navigate(
        {
          ...s,
          line,
          column,
          find: text,
          found: result.total + (result.total === 1 ? ' matching line' : ' matching lines'),
        },
        { focusFind: true },
      );
    } catch (e) {
      if (valid()) searchStatus.textContent = e.message;
    }
  };
  searchBar.onsubmit = (e) => {
    e.preventDefault();
    void findMatch(1, true);
  };
  searchBar.append(
    term,
    button('Previous match', () => void findMatch(-1, true), 'reader-button'),
    button('Next match', () => void findMatch(1, true), 'reader-button'),
    searchStatus,
    button(
      'Close search',
      () => {
        s.find = '';
        s.found = '';
        searchBar.hidden = true;
        find.focus();
      },
      'reader-button',
    ),
  );
  const block = el('div', 'code-sheet numbered-source reader-code' + (wrap ? ' read-wrap' : ''));
  block.tabIndex = 0;
  block.setAttribute('role', 'region');
  block.setAttribute('aria-label', 'Source excerpt');
  function lineRow(page, i) {
    const text = page.lines[i],
      n = page.first + i,
      selected = n === s.line,
      row = el('div', selected ? 'at' : ''),
      num = button(
        String(n),
        () => navigate({ ...s, line: n, column: undefined }, { focusLine: true }),
        'source-number',
      );
    row.dataset.line = n;
    num.dataset.line = n;
    num.tabIndex = selected ? 0 : -1;
    num.setAttribute('aria-label', 'Select line ' + n);
    if (selected) num.setAttribute('aria-current', 'true');
    const code = markedLine(text, page.focus?.line === n ? [] : page.marks?.[i]);
    if (page.focus?.line === n) {
      let at = page.focus.column - page.focus.startColumn;
      if (at > 0 && /[\uDC00-\uDFFF]/.test(text[at] ?? '')) at--;
      const token =
        s.find && text.slice(at, at + s.find.length).toLowerCase() === s.find.toLowerCase()
          ? text.slice(at, at + s.find.length)
          : (/^[\p{L}\p{N}_$-]{1,64}/u.exec(text.slice(at))?.[0] ??
            String.fromCodePoint(text.codePointAt(at) ?? 32));
      code.replaceChildren(
        (page.focus.startColumn > 1 ? '…' : '') + text.slice(0, at),
        el('mark', 'source-point', token),
        text.slice(at + token.length) + (page.focus.more ? '…' : ''),
      );
    }
    row.append(num, code);
    return row;
  }
  block.append(...src.lines.map((_, i) => lineRow(src, i)));
  const footer = el('form', 'source-controls reader-footer'),
    jump = el('input'),
    label = el('label', '', 'Go to line');
  jump.type = 'number';
  jump.id = 'source-jump';
  label.htmlFor = jump.id;
  jump.min = 1;
  jump.max = src.total;
  jump.value = s.line;
  const pager = el('div', 'reader-pages'),
    range = el('span');
  let first = src.first,
    last = first + src.lines.length - 1;
  const prev = button(
      'Previous lines',
      () => navigate({ ...s, line: Math.max(1, first - 20), column: undefined }),
      'reader-button',
    ),
    next = button(
      'Next lines',
      () => navigate({ ...s, line: Math.min(src.total, last + 9), column: undefined }),
      'reader-button',
    );
  function updateRange() {
    prev.disabled = first <= 1;
    next.disabled = last >= src.total;
    range.textContent = 'Lines ' + first + '–' + last + ' of ' + src.total;
  }
  updateRange();
  pager.append(prev, range, next);
  let loading = false,
    lastScroll = 0;
  block.addEventListener(
    'scroll',
    async () => {
      const dir = block.scrollTop >= lastScroll ? 1 : -1;
      lastScroll = block.scrollTop;
      if (loading || !valid() || block.clientHeight === 0) return;
      if (
        dir > 0
          ? last >= src.total || block.scrollHeight - block.scrollTop - block.clientHeight > 52
          : first <= 1 || block.scrollTop > 52
      )
        return;
      loading = true;
      try {
        const page = await api('source', {
          file,
          line: dir > 0 ? Math.min(src.total, last + 9) : Math.max(1, first - 20),
          view: 'text',
        });
        if (!valid() || !block.isConnected || page.hash !== src.hash) return;
        const rows = page.lines
          .map((_, i) => {
            const n = page.first + i;
            return (dir > 0 ? n > last : n < first) ? lineRow(page, i) : null;
          })
          .filter(Boolean);
        if (!rows.length) return;
        const anchor = visibleSourceRow(block),
          position = anchor?.getBoundingClientRect().top;
        if (dir > 0) block.append(...rows);
        else block.prepend(...rows);
        while (block.children.length > 168)
          (dir > 0 ? block.firstElementChild : block.lastElementChild).remove();
        first = Number(block.firstElementChild.dataset.line);
        last = Number(block.lastElementChild.dataset.line);
        if (anchor?.isConnected) block.scrollTop += anchor.getBoundingClientRect().top - position;
        lastScroll = block.scrollTop;
        updateRange();
      } catch (e) {
        if (valid()) range.textContent = e.message;
      } finally {
        loading = false;
      }
    },
    { passive: true },
  );
  footer.onsubmit = (e) => {
    e.preventDefault();
    navigate({ ...s, line: Number(jump.value), column: undefined }, { focusLine: true });
  };
  footer.append(pager, label, jump, el('button', 'reader-button', 'Go'));
  body.append(toolbar, searchBar, block, footer);
  if (opts.restore) {
    const row = block.querySelector('[data-line="' + s.topLine + '"]');
    if (row)
      block.scrollTop +=
        row.getBoundingClientRect().top - block.getBoundingClientRect().top - (s.offset ?? 0);
    else block.scrollTop = s.scroll ?? 0;
  }
  if (opts.focusFind) term.focus({ preventScroll: true });
  else if (opts.focusLine) {
    const point = block.querySelector('.source-point') ?? block.querySelector('.at');
    block.querySelector('[aria-current]')?.focus({ preventScroll: true });
    point?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}
