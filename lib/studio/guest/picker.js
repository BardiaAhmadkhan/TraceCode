(() => {
  const listen = EventTarget.prototype.addEventListener;
  const documentId = crypto.randomUUID();
  function measureAppearance(node) {
    if (!node?.getBoundingClientRect) return null;
    const box = node.getBoundingClientRect(),
      computed = getComputedStyle(node),
      css = {},
      rules = [];
    for (const key of [
      'color',
      'backgroundColor',
      'fontSize',
      'fontWeight',
      'display',
      'gap',
      'padding',
      'borderRadius',
    ])
      css[key] = computed[key];
    const props = [
      'color',
      'background-color',
      'font-size',
      'font-weight',
      'padding',
      'gap',
      'border-radius',
      'display',
      'width',
      'height',
      'line-height',
    ];
    const limit = 8000,
      start = performance.now();
    let visited = 0,
      limited = false;
    function visit(list, file) {
      for (const rule of list) {
        if (++visited > limit || (visited % 64 === 0 && performance.now() - start > 65)) {
          limited = true;
          return;
        }
        const selector = rule.selectorText;
        if (selector && selector.length <= 130 && rule.style) {
          let matches = false;
          try {
            matches = node.matches(selector);
          } catch {
            continue;
          }
          if (!matches) continue;
          let score = 0;
          for (const prop of props) {
            const declared = rule.style.getPropertyValue(prop);
            if (declared) {
              score += 2;
              if (declared === computed.getPropertyValue(prop)) score++;
              if (rule.style.getPropertyPriority(prop)) score++;
            }
          }
          if (!score) continue;
          if (selector.includes('#')) score += 3;
          if (/[.\[:]/.test(selector)) score += 2;
          if (selector.trim() === '*') score -= 4;
          rules.push({ file, selector, score, order: visited });
          rules.sort((a, b) => b.score - a.score || b.order - a.order);
          if (rules.length > 8) rules.pop();
        } else if (rule.cssRules) {
          const grouping = rule.constructor?.name;
          if (
            (grouping === 'CSSMediaRule' && matchMedia(rule.conditionText).matches) ||
            (grouping === 'CSSSupportsRule' && CSS.supports(rule.conditionText)) ||
            grouping === 'CSSLayerBlockRule'
          )
            visit(rule.cssRules, file);
          if (limited) return;
        }
      }
    }
    for (const sheet of document.styleSheets) {
      if (limited) break;
      try {
        const url = new URL(sheet.href || location.href, location.href);
        if (
          url.origin !== location.origin ||
          sheet.disabled ||
          (sheet.media.mediaText && !matchMedia(sheet.media.mediaText).matches)
        )
          continue;
        visit(sheet.cssRules, decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html');
      } catch {
        /* Some stylesheets do not expose their rules. */
      }
    }
    return {
      tag: node.localName,
      viewport: [innerWidth, innerHeight],
      box: [box.width, box.height],
      css,
      rules: rules.map(({ file, selector }) => ({ file, selector })),
      limited,
    };
  }

  let ids = new WeakMap(),
    viewAddress = location.href;
  const known = new Map();
  const released = new FinalizationRegistry((id) => known.delete(id));
  const palette = {
    hover: { ink: '#425bc5', wash: 'rgba(73,96,208,.17)' },
    selected: { ink: '#096c64', wash: 'rgba(23,139,119,.22)' },
  };
  let pick,
    hover,
    selected = new Map(),
    requested = [],
    presence,
    observer,
    raf = 0,
    swallowRelease;
  const namespace = 'tc' + crypto.randomUUID().replaceAll('-', '');
  const sheets = new Map(),
    marks = [];
  function checkView() {
    if (viewAddress === location.href) return;
    viewAddress = location.href;
    ids = new WeakMap();
    known.clear();
    selected.clear();
    hover = null;
  }
  function signature(src) {
    return JSON.stringify([src.file, src.line, src.column, src.hash, src.feature, src.label]);
  }
  function identity(el, src) {
    checkView();
    const current = signature(src),
      old = ids.get(el);
    if (old?.signature === current) return old.id;
    if (old) {
      known.delete(old.id);
      selected.delete(old.id);
    }
    const id = crypto.randomUUID();
    ids.set(el, { id, signature: current });
    known.set(id, new WeakRef(el));
    released.unregister(el);
    released.register(el, id, el);
    return id;
  }
  function painted(style) {
    return (
      style.backgroundImage !== 'none' ||
      !/^(?:transparent|rgba\([^)]*,\s*0(?:\.0+)?\)|[^()]+\([^)]*\/\s*0(?:\.0+)?%?\))$/.test(
        style.backgroundColor,
      ) ||
      style.boxShadow !== 'none' ||
      ['Top', 'Right', 'Bottom', 'Left'].some(
        (side) =>
          parseFloat(style['border' + side + 'Width']) > 0 &&
          style['border' + side + 'Style'] !== 'none' &&
          !/(?:,\s*0|\/\s*0)\s*\)$/.test(style['border' + side + 'Color']),
      )
    );
  }
  function solidHalo(style) {
    let spread = 0;
    for (const layer of style.boxShadow.split(/,(?![^()]*\))/)) {
      if (layer.includes('inset')) continue;
      const lengths = [...layer.matchAll(/(-?(?:\d+\.?\d*|\.\d+))px\b/g)].map((m) => Number(m[1]));
      if (lengths.length === 4 && lengths.slice(0, 3).every((n) => n === 0))
        spread = Math.max(spread, lengths[3]);
    }
    return spread;
  }
  function markBox(el, kind, style, pseudo) {
    const width = kind === 'selected' ? 3 : 2,
      halo = solidHalo(style);
    const rgb = /^rgb\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/.exec(style.backgroundColor);
    const dark = rgb && !halo && 0.2126 * rgb[1] + 0.7152 * rgb[2] + 0.0722 * rgb[3] < 106;
    const color = dark ? (kind === 'selected' ? '#9de6cd' : '#c5d4ff') : palette[kind].ink;
    const geometry = typeof SVGGeometryElement !== 'undefined' && el instanceof SVGGeometryElement;
    const props = geometry
      ? {
          stroke: color,
          strokeWidth: Math.max(width, parseFloat(style.strokeWidth) || 0) + 'px',
          vectorEffect: 'non-scaling-stroke',
        }
      : {
          outlineColor: color,
          outlineStyle: 'solid',
          outlineWidth: width + 'px',
          outlineOffset: halo - width + 'px',
        };
    if (!geometry && (style.clipPath !== 'none' || (style.maskImage && style.maskImage !== 'none'))) {
      // The browser applies the authored clip or mask to the tint, including during transforms.
      props.boxShadow =
        (style.boxShadow === 'none' ? '' : style.boxShadow + ', ') +
        'inset 0 0 0 100vmax ' +
        palette[kind].wash;
      props.filter = (style.filter === 'none' ? '' : style.filter + ' ') + 'brightness(0.94)';
    }
    try {
      marks.push(
        el.animate([props, props], {
          duration: 1,
          fill: 'both',
          ...(pseudo && { pseudoElement: pseudo }),
        }),
      );
    } catch {}
  }
  function sheetFor(root) {
    if (sheets.has(root)) return true;
    if (!globalThis.Highlight || !CSS.highlights || !('adoptedStyleSheets' in root)) return false;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(
        Object.entries(palette)
          .map(
            ([kind, c]) =>
              '::highlight(' +
              namespace +
              kind +
              '){background-color:' +
              c.wash +
              ';text-decoration:underline ' +
              (kind === 'hover' ? 'solid' : 'double') +
              ' ' +
              c.ink +
              '}',
          )
          .join('\n'),
      );
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      sheets.set(root, sheet);
      return true;
    } catch {
      return false;
    }
  }
  function fragments(root, kind, ranges) {
    let visited = 0,
      count = 0;
    function visit(node) {
      if (++visited > 160 || count >= 64) return;
      if (node.nodeType === 3) {
        if (!node.data.trim()) return;
        const range = document.createRange();
        range.selectNodeContents(node);
        if (!range.getClientRects().length) return;
        if (sheetFor(node.getRootNode())) ranges.push(range);
        else if (node.parentElement)
          markBox(node.parentElement, kind, getComputedStyle(node.parentElement));
        count++;
        return;
      }
      if (node.nodeType !== 1 || node.matches('script,style,template,noscript,defs')) return;
      const s = getComputedStyle(node);
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return;
      if (
        (s.display !== 'contents' && painted(s)) ||
        node.matches('img,video,canvas,iframe,input,textarea,select,button,hr') ||
        (typeof SVGGeometryElement !== 'undefined' && node instanceof SVGGeometryElement)
      ) {
        markBox(node, kind, s);
        count++;
        return;
      }
      for (const pseudo of ['::before', '::after']) {
        const p = getComputedStyle(node, pseudo);
        if (p.content !== 'none' && p.content !== 'normal' && p.display !== 'none' && painted(p)) {
          markBox(node, kind, p, pseudo);
          count++;
        }
      }
      const children =
        node.localName === 'slot'
          ? node.assignedNodes({ flatten: true })
          : (node.shadowRoot?.childNodes ?? node.childNodes);
      for (const child of children) {
        if (visited >= 160 || count >= 64) break;
        visit(child);
      }
    }
    visit(root);
    // An unpainted empty box still has an authored position and size.
    if (!count) markBox(root, kind, getComputedStyle(root));
  }
  function clearMarks() {
    for (const effect of marks.splice(0)) effect.cancel();
    for (const kind of Object.keys(palette)) globalThis.CSS?.highlights?.delete(namespace + kind);
  }
  function paint() {
    raf = 0;
    clearMarks();
    if (!pick) return;
    checkView();
    const missing = requested.filter((id) => !selected.get(id)?.isConnected);
    const stamp = missing.join('/');
    if (stamp !== presence) {
      presence = stamp;
      post('tracecode.pick-presence', { missing });
    }
    const ranges = { hover: [], selected: [] };
    if (hover?.isConnected && !selected.has(ids.get(hover))) fragments(hover, 'hover', ranges.hover);
    for (const el of selected.values()) if (el?.isConnected) fragments(el, 'selected', ranges.selected);
    for (const [kind, list] of Object.entries(ranges)) {
      if (!list.length) continue;
      const highlight = new Highlight();
      for (const range of list) highlight.add(range);
      CSS.highlights.set(namespace + kind, highlight);
    }
  }
  function redraw() {
    if (pick && !raf) raf = requestAnimationFrame(paint);
  }
  function finish() {
    pick = null;
    hover = null;
    selected.clear();
    requested = [];
    presence = undefined;
    observer?.disconnect();
    observer = null;
    cancelAnimationFrame(raf);
    raf = 0;
    clearMarks();
    for (const [root, sheet] of sheets)
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
    sheets.clear();
  }
  function target(event) {
    const path = event.composedPath().filter((n) => n?.nodeType === 1);
    const hit = path[0];
    if (!hit) return null;
    // A label or an icon inside one interactive control belongs to that control. An independently
    // named nested feature stays selectable even when it shares the control's implementation.
    for (const node of path) {
      if (
        node.matches(
          'button,a[href],label,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="tab"]',
        )
      )
        return node;
      if (node.hasAttribute('data-tracecode-feature')) break;
    }
    return hit;
  }
  function describe(node, measured = true) {
    const parents = [];
    for (let n = node; n; n = n.assignedSlot ?? n.parentElement ?? n.getRootNode()?.host)
      parents.push(n);
    const owner = parents.find((n) => n.hasAttribute('data-tracecode-file')),
      d = owner?.dataset;
    const named = node
      .getAttribute('aria-labelledby')
      ?.split(/\s+/)
      .map((id) => node.getRootNode().getElementById?.(id)?.textContent)
      .filter(Boolean)
      .join(' ');
    const feature = parents.find((n) => n.hasAttribute('data-tracecode-feature'))?.dataset
      .tracecodeFeature;
    let label =
      node.getAttribute('aria-label') ||
      named ||
      node.getAttribute('alt') ||
      node.getAttribute('title') ||
      (!node.isContentEditable &&
        !node.matches('input,textarea,body,html') &&
        (node.innerText ?? node.textContent)?.trim().slice(0, 150)) ||
      feature ||
      node.localName;
    if (/^\s*\d{1,3}\s*$/.test(label) && !named && !node.getAttribute('aria-label')) {
      const title = parents
        .find((n) => n.matches('li,[role="listitem"]'))
        ?.querySelector('strong,h2,h3,h4,[role="heading"]')
        ?.textContent?.trim();
      if (title) label = label.trim() + ' · ' + title;
    }
    const source = {
      file: d?.tracecodeFile,
      line: Number(d?.tracecodeLine),
      column: Number(d?.tracecodeColumn) || 1,
      hash: d?.tracecodeHash,
      feature,
      label: label.replace(/\s+/g, ' ').trim().slice(0, 80),
      ancestor: !!owner && owner !== node,
    };
    if (!measured) return source;
    return {
      ...source,
      trail: parents
        .filter((n) => !['html', 'body'].includes(n.localName))
        .slice(0, 5)
        .map((n) => {
          const attrs = {};
          for (const key of [
            'id',
            'data-testid',
            'data-test',
            'name',
            'role',
            'type',
            'for',
            'class',
            'aria-label',
          ]) {
            const v = n.getAttribute(key);
            if (v && v.length <= 160) attrs[key] = v;
          }
          const label =
            !n.isContentEditable && !n.matches('input,textarea,select,option')
              ? [...n.childNodes]
                  .filter((ch) => ch.nodeType === 3)
                  .map((ch) => ch.textContent)
                  .join(' ')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 160)
              : '';
          return { tag: n.localName, attrs, label };
        }),
      appearance: measureAppearance(node),
    };
  }
  function post(type, data = {}) {
    if (pick) parent.postMessage({ type, key: pick.key, ...data }, pick.origin);
  }
  function restore(list) {
    checkView();
    requested = Array.isArray(list)
      ? [...new Set(list.filter((id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)))]
      : [];
    selected = new Map(
      requested
        .map((id) => [id, known.get(id)?.deref()])
        .filter(([id, node]) => {
          if (!node?.isConnected) return false;
          return (
            selected.get(id) === node || ids.get(node)?.signature === signature(describe(node, false))
          );
        }),
    );
    redraw();
  }
  listen.call(window, 'message', (e) => {
    if (
      window === parent ||
      e.source !== parent ||
      !window[Symbol.for('tracecode.preview.parent')](e.origin)
    )
      return;
    const m = e.data;
    if (m?.type === 'tracecode.picker-stop' && m.renderer !== 'flet') {
      if (pick?.key === m.key) finish();
      if (!pick) parent.postMessage({ type: 'tracecode.picker-stopped', key: m.key }, e.origin);
      return;
    }
    if (m?.type === 'tracecode.selection' && pick?.key === m.key) {
      restore(m.ids);
      return;
    }
    if (m?.renderer === 'flet') return;
    if (m?.type !== 'tracecode.picker' || typeof m.key !== 'string' || !/^[-a-f0-9]{36}$/.test(m.key))
      return;
    finish();
    pick = { key: m.key, origin: e.origin, multiple: !!m.multiple };
    restore(m.ids);
    observer = new MutationObserver(redraw);
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-expanded'],
    });
    post('tracecode.picker-ready', { documentId });
  });
  for (const type of ['pointermove', 'pointerover', 'focusin'])
    listen.call(
      window,
      type,
      (e) => {
        if (!pick) return;
        const next = target(e);
        if (next !== hover) {
          hover = next;
          redraw();
        }
      },
      true,
    );
  listen.call(
    window,
    'pointerout',
    (e) => {
      if (pick && !e.relatedTarget) {
        hover = null;
        redraw();
      }
    },
    true,
  );
  listen.call(window, 'pagehide', finish);
  listen.call(window, 'resize', redraw);
  for (const type of [
    'pointerdown',
    'pointerup',
    'mousedown',
    'mouseup',
    'touchstart',
    'click',
    'dblclick',
    'auxclick',
    'contextmenu',
    'submit',
    'keydown',
    'keyup',
  ]) {
    listen.call(
      window,
      type,
      (e) => {
        if (!e.isTrusted) return;
        if (type === 'keyup' && swallowRelease === e.key) {
          swallowRelease = null;
          e.stopImmediatePropagation();
          if (e.cancelable) e.preventDefault();
          return;
        }
        if (type === 'keydown') swallowRelease = null;
        if (!pick) return;
        e.stopImmediatePropagation();
        if (type === 'touchstart' || (type === 'keydown' && e.key === 'Tab')) return;
        if (e.cancelable) e.preventDefault();
        if (type === 'keydown' && e.key === 'Escape') {
          swallowRelease = e.key;
          post('tracecode.pick-cancelled');
          finish();
          return;
        }
        if (type === 'keydown' && e.key === 'Enter' && (e.ctrlKey || e.metaKey) && pick.multiple) {
          swallowRelease = e.key;
          pick.activation = null;
          post('tracecode.pick-finish');
          return;
        }
        if (type === 'keydown' && (e.key === 'Enter' || e.key === ' ')) {
          if (!e.repeat) pick.activation = e.key;
          return;
        }
        if (type !== 'click' && !(type === 'keyup' && pick.activation && e.key === pick.activation))
          return;
        pick.activation = null;
        const node = target(e);
        if (!node) return;
        if (e.shiftKey) pick.multiple = true;
        // Keep intercepting input until Studio acknowledges completion or cancellation.
        const src = describe(node);
        post('tracecode.picked', { id: identity(node, src), multiple: pick.multiple, src });
      },
      { capture: true, passive: false },
    );
  }
})();
