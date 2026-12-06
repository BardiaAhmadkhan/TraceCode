// A wrapped source line can occupy several display lines. Size each excerpt from its actual
// rows and keep the selected operation visible, including at enlarged text sizes.
function readersIn(panel) {
  return [...panel.querySelectorAll('.code-sheet[data-fit-source]')].map((block) => {
    const rows = [...block.children],
      focus = rows.findIndex((row) => row.classList.contains('at'));
    const radius = Number(block.dataset.radius);
    return {
      block,
      rows,
      focus,
      auto: block.dataset.fitSource === 'auto' && focus >= 0,
      start: Math.max(0, focus - radius),
      end: Math.min(rows.length - 1, focus + radius),
      more: block.closest('.operation-excerpt')?.querySelector('.excerpt-more'),
    };
  });
}
function showRange(reader) {
  if (reader.auto)
    reader.rows.forEach((row, i) => {
      row.hidden = i < reader.start || i > reader.end;
    });
}
function addLine(reader, available) {
  const { start, end, focus, heights } = reader;
  const before = heights[start - 1] ?? Infinity,
    after = heights[end + 1] ?? Infinity;
  if (before > available && after > available) return 0;
  if (before <= available && (after > available || focus - start <= end - focus)) {
    reader.start--;
    return before;
  }
  reader.end++;
  return after;
}
// A jump should reveal the operations below a heading while keeping the application in place.
export function revealEvidence(target) {
  if (!target) return;
  const panel = target.closest('#click-evidence');
  if (
    panel &&
    panel.scrollHeight > panel.clientHeight + 1 &&
    getComputedStyle(panel).overflowY === 'auto'
  ) {
    const toolbar = panel.querySelector('.inspector-top');
    const inset = toolbar && getComputedStyle(toolbar).position === 'sticky' ? toolbar.offsetHeight : 0;
    const top =
      target.getBoundingClientRect().top -
      panel.getBoundingClientRect().top +
      panel.scrollTop -
      inset -
      8;
    panel.scrollTop = Math.max(0, top);
  } else target.scrollIntoView({ block: 'nearest' });
}
export function fitEvidence(panel) {
  const grid = panel.parentElement,
    preview = grid?.querySelector(':scope > .app-frame');
  if (!preview) return () => {};
  const iframe = preview.querySelector('#application-frame'),
    history = panel.querySelector('#captured-interaction'),
    controls = history?.closest('.inspector-history'),
    footer = panel.querySelector('.inspector-foot');
  let frame = 0,
    active = true,
    lastSize = '';
  function historyRows(n) {
    if (!history) return;
    const size = n > 1 ? n : 0;
    const arrowFocused =
      controls.contains(document.activeElement) &&
      document.activeElement.classList.contains('history-step');
    if (history.size !== size) history.size = size;
    controls.classList.toggle('history-visible', Boolean(size));
    if (size && arrowFocused) history.focus({ preventScroll: true });
  }
  function fitPreview(mode) {
    if (!iframe || mode === 'stack') {
      grid.style.removeProperty('--evidence-frame-height');
      return;
    }
    const top = grid.getBoundingClientRect().top + window.scrollY,
      chrome = preview.offsetHeight - iframe.offsetHeight;
    const band = mode === 'below' ? panel.offsetHeight + parseFloat(getComputedStyle(grid).rowGap) : 0;
    const height = Math.max(260, Math.floor(window.innerHeight - top - chrome - band - 16));
    grid.style.setProperty('--evidence-frame-height', height + 'px');
  }
  function remaining() {
    return (
      panel.getBoundingClientRect().top +
      panel.clientTop +
      panel.clientHeight -
      (footer.getBoundingClientRect().bottom + panel.scrollTop)
    );
  }
  function measure(force = false) {
    if (!active || !panel.isConnected || panel.hidden || !preview.offsetHeight || !footer) return;
    const width = grid.clientWidth,
      side = window.matchMedia('(min-width:761px)').matches;
    const viewportKey = [panel.dataset.trace, window.innerWidth, window.innerHeight].join('/');
    const canDock = side && width >= 810 && window.innerHeight >= 650;
    const dock =
      canDock && (panel.dataset.brief === 'true' || panel.dataset.compactSize === viewportKey);
    const mode = dock ? 'below' : side ? 'side' : 'stack';
    grid.dataset.evidenceDock = mode;
    panel.dataset.evidenceFit = mode;
    if (mode !== 'below') fitPreview(mode);
    const height = preview.offsetHeight,
      size = [mode, width, panel.clientWidth, height, window.innerHeight].join('/');
    if (!force && size === lastSize) return;
    lastSize = size;
    if (mode === 'side') panel.style.setProperty('--evidence-space', height + 'px');
    else panel.style.removeProperty('--evidence-space');
    historyRows(0);
    const readers = readersIn(panel),
      automatic = readers.filter((r) => r.auto);
    for (const r of readers) {
      if (r.more) r.more.hidden = false;
      if (r.auto) for (const row of r.rows) row.hidden = false;
    }
    // Read all heights together, before applying any of the proposed display ranges.
    for (const r of automatic) r.heights = r.rows.map((row) => row.offsetHeight);
    automatic.forEach(showRange);
    if (mode === 'side') {
      if (history && history.options.length > 1) {
        const count = Math.min(4, history.options.length);
        if (remaining() >= count * 29 + (automatic.length ? 55 : 12)) historyRows(count);
      }
      let space = Math.max(0, remaining()),
        used;
      do {
        used = 0;
        for (const r of automatic) {
          const pixels = addLine(r, space);
          space -= pixels;
          used += pixels;
        }
      } while (used > 0);
    } else if (mode === 'below') {
      for (const r of automatic) {
        r.start = 0;
        r.end = r.rows.length - 1;
      }
    }
    for (const r of automatic) {
      showRange(r);
      if (r.more) r.more.hidden = r.start === 0 && r.end === r.rows.length - 1;
    }
    if (
      mode === 'side' &&
      history?.size > 1 &&
      history.options.length > history.size &&
      remaining() > 35
    ) {
      const step = history.options[0].getBoundingClientRect().height || 28;
      const initial = history.size;
      let wanted = Math.min(history.options.length, initial + Math.floor(remaining() / step));
      historyRows(wanted);
      while (wanted > initial && remaining() < 0) historyRows(--wanted);
    }
    if (mode === 'below') fitPreview(mode);
    if (force)
      for (const r of readers) {
        if (!r.auto && r.rows[r.focus] && r.block.scrollHeight > r.block.clientHeight) {
          const at =
            r.rows[r.focus].getBoundingClientRect().top -
            r.block.getBoundingClientRect().top +
            r.block.scrollTop;
          r.block.scrollTop = Math.max(
            0,
            at - r.block.clientHeight / 2 + r.rows[r.focus].offsetHeight / 2,
          );
        }
      }
    // If everything is already shown, the application gets the width back. Do not
    // move a panel just because someone collapsed a file or while more operations are hidden.
    if (
      mode === 'side' &&
      canDock &&
      !panel.querySelector('[data-span][aria-expanded=false],.stage-more:not([hidden])') &&
      readers.every((r) => r.auto && r.start === 0 && r.end === r.rows.length - 1) &&
      (!history || history.size >= history.options.length) &&
      remaining() > Math.max(110, height * 0.18)
    ) {
      panel.dataset.compactSize = viewportKey;
      lastSize = '';
      schedule();
    }
  }
  function schedule() {
    if (!frame && active)
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
  }
  function changed(event) {
    if (event.target.closest('.stage-more')) {
      delete panel.dataset.compactSize;
      lastSize = '';
      schedule();
    }
  }
  const observer = new ResizeObserver(schedule);
  observer.observe(preview);
  observer.observe(grid);
  window.addEventListener('resize', schedule);
  panel.addEventListener('click', changed);
  measure(true);
  document.fonts.ready.then(() => {
    if (active) {
      lastSize = '';
      schedule();
    }
  });
  return () => {
    active = false;
    observer.disconnect();
    cancelAnimationFrame(frame);
    window.removeEventListener('resize', schedule);
    panel.removeEventListener('click', changed);
    delete grid.dataset.evidenceDock;
    delete panel.dataset.evidenceFit;
    grid.style.removeProperty('--evidence-frame-height');
    panel.style.removeProperty('--evidence-space');
  };
}
