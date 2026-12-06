// Installed before the pinned Flutter renderer starts. The application owns its
// widgets. Weak references allow unmounted views and their state to be collected.
(() => {
  const layoutKey = Symbol.for('tracecode.flet.layout'),
    bridgeKey = Symbol.for('tracecode.flet');
  const entries = new Map(),
    identities = new Map();
  let adapter,
    revision = 0,
    selection,
    releaseKey;
  globalThis[layoutKey] = {
    elementId,
    get adapter() {
      return !!adapter;
    },
    connect(value) {
      adapter = value;
    },
    mount(id, element) {
      if (typeof id !== 'string') return;
      if (entries.get(id)?.deref() === element) return;
      if (entries.size >= 8192) {
        for (const [key, ref] of entries) {
          const e = ref.deref();
          if (!e || !adapter.box(e)) entries.delete(key);
        }
        if (entries.size >= 8192) entries.delete(entries.keys().next().value);
      }
      entries.set(id, new WeakRef(element));
      revision++;
    },
  };
  const origin = location.ancestorOrigins?.[0];
  const documentId = crypto.randomUUID();
  const tell = (p, type, extra = {}) => {
    if (selection === p) parent.postMessage({ type, key: p.key, ...extra }, p.origin);
  };
  const signature = (r) => JSON.stringify([r.source, r.handlers]);
  function elementId(view, r) {
    const key = JSON.stringify([view, r.id, signature(r)]);
    if (!identities.has(key)) {
      if (identities.size >= 4096) identities.delete(identities.keys().next().value);
      identities.set(key, crypto.randomUUID());
    }
    return identities.get(key);
  }
  function index(p, force = false) {
    if (!adapter) return null;
    if (!force && p.index && p.index.revision === revision && performance.now() - p.index.time < 100)
      return p.index;
    const byBox = new Map(),
      byId = new Map();
    let root;
    for (const row of p.rows) {
      const e = entries.get(row.id)?.deref();
      if (!e) continue;
      const box = adapter.box(e),
        size = box && adapter.size(box),
        owner = box && adapter.root(box);
      if (!owner || !size || size.a <= 0 || size.b <= 0) continue;
      root ??= owner;
      if (owner !== root) continue;
      const item = { row, box, size, depth: adapter.depth(e), key: elementId(p.view, row) };
      const prev = byBox.get(box);
      if (!prev || item.depth > prev.depth) byBox.set(box, item);
      byId.set(item.key, item);
    }
    const view = document.querySelector('flutter-view')?.getBoundingClientRect(),
      logical = root && adapter.viewport(root);
    if (!view?.width || !view.height || !logical?.a || !logical?.b) return null;
    return (p.index = {
      byBox,
      byId,
      root,
      view,
      sx: view.width / logical.a,
      sy: view.height / logical.b,
      revision,
      time: performance.now(),
    });
  }
  function hit(map, x, y) {
    if (!map) return;
    const { view, sx, sy } = map;
    if (x < view.left || y < view.top || x >= view.right || y >= view.bottom) return;
    const path = adapter.hit(map.root, (x - view.left) / sx, (y - view.top) / sy);
    // Flutter can put translucent global listeners before the actual widget in its
    // hit result. A modal barrier excludes the covered widgets from this path.
    for (const target of path) {
      let leaf;
      for (let box = target; box; box = adapter.parent(box)) {
        const item = map.byBox.get(box);
        if (!item) continue;
        leaf ??= item;
        if (item.row.handlers.length) return item;
      }
      if (leaf) return leaf;
    }
    // When accessibility is enabled, the engine can route input through an HTML
    // semantics node. Require its exact on-screen bounds and one live binding.
    let node = document.elementFromPoint(x, y);
    while (node?.shadowRoot) {
      const inner = node.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === node) break;
      node = inner;
    }
    const semantic = node?.closest('flt-semantics');
    if (!semantic) return;
    const rect = semantic.getBoundingClientRect(),
      candidates = [];
    for (const item of map.byId.values()) {
      const pts = corners(map, item),
        xs = pts.map((v) => v[0]),
        ys = pts.map((v) => v[1]);
      if (
        Math.max(
          Math.abs(Math.min(...xs) - rect.left),
          Math.abs(Math.max(...xs) - rect.right),
          Math.abs(Math.min(...ys) - rect.top),
          Math.abs(Math.max(...ys) - rect.bottom),
        ) <= 1
      )
        candidates.push(item);
    }
    const controls = candidates.filter((c) => c.row.handlers.length);
    return controls.length === 1 ? controls[0] : candidates.length === 1 ? candidates[0] : undefined;
  }
  function corners(map, item) {
    const m = adapter.matrix(item.box),
      w = item.size.a,
      h = item.size.b;
    return [
      [0, 0],
      [w, 0],
      [w, h],
      [0, h],
    ].map(([x, y]) => {
      const z = m[3] * x + m[7] * y + m[15];
      return [
        map.view.left + (map.sx * (m[0] * x + m[4] * y + m[12])) / z,
        map.view.top + (map.sy * (m[1] * x + m[5] * y + m[13])) / z,
      ];
    });
  }
  function draw(ctx, item, pts, selected) {
    if (!pts.flat().every(Number.isFinite)) return;
    const [[x, y], [bx, by], , [dx, dy]] = pts,
      w = item.size.a,
      h = item.size.b;
    ctx.save();
    ctx.lineWidth = 2;
    ctx.strokeStyle = selected ? '#096c64' : '#425bc5';
    ctx.fillStyle = selected ? 'rgba(23,139,119,.18)' : 'rgba(73,96,208,.14)';
    ctx.beginPath();
    const radius = item.row.radius;
    if (
      radius !== undefined &&
      Math.abs(pts[2][0] - (bx + dx - x)) < 0.1 &&
      Math.abs(pts[2][1] - (by + dy - y)) < 0.1
    ) {
      ctx.transform((bx - x) / w, (by - y) / w, (dx - x) / h, (dy - y) / h, x, y);
      ctx.roundRect(0, 0, w, h, Math.min(radius, w / 2, h / 2));
    } else {
      ctx.moveTo(x, y);
      for (const [px, py] of pts.slice(1)) ctx.lineTo(px, py);
      ctx.closePath();
    }
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  function paint(p, time = 0) {
    if (selection !== p) return;
    p.frame = requestAnimationFrame((next) => paint(p, next));
    if (time && time - (p.lastPaint ?? -Infinity) < 32) return;
    p.lastPaint = time;
    const canvas = p.canvas,
      dpr = Math.min(devicePixelRatio || 1, 3),
      cw = Math.ceil(innerWidth * dpr),
      ch = Math.ceil(innerHeight * dpr);
    try {
      const map = index(p),
        outlines = [];
      if (map) {
        const hover = p.point ? hit(map, ...p.point) : map.byId.get(p.keyboard);
        for (const id of p.ids) {
          const item = map.byId.get(id);
          if (item) outlines.push([item, corners(map, item), true]);
        }
        if (hover && !p.ids.has(hover.key)) outlines.push([hover, corners(map, hover), false]);
        const missing = [...p.ids].filter((id) => !map.byId.has(id)),
          stamp = missing.join(',');
        if (p.presence !== stamp) {
          p.presence = stamp;
          tell(p, 'tracecode.pick-presence', { missing });
        }
      }
      const view = map?.view,
        stamp = JSON.stringify([
          cw,
          ch,
          dpr,
          view && [view.left, view.top, view.width, view.height],
          ...outlines.map(([item, pts, selected]) => [item.key, pts, item.row.radius, selected]),
        ]);
      if (stamp === p.drawn) return;
      p.drawn = stamp;
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      if (!view || !outlines.length) return;
      ctx.save();
      try {
        ctx.beginPath();
        ctx.rect(view.left, view.top, view.width, view.height);
        ctx.clip();
        for (const [item, pts, selected] of outlines) draw(ctx, item, pts, selected);
      } finally {
        ctx.restore();
      }
    } catch {
      p.index = null;
      p.drawn = null;
    }
  }
  // The optical canvas and the accessibility placeholder can live in sibling
  // layers or in an open shadow root, depending on Flutter's view bootstrap.
  function enableSemantics(p) {
    if (p.semanticsRequested) return;
    const roots = [document];
    for (let i = 0; i < roots.length && i < 16; i++) {
      const root = roots[i],
        element = root.querySelector('flt-semantics-placeholder');
      if (element) {
        element.click();
        p.semanticsRequested = true;
        return;
      }
      for (const host of root.querySelectorAll(
        'flutter-view,flt-glass-pane,flt-semantics-host,flt-scene-host',
      )) {
        if (host.shadowRoot && !roots.includes(host.shadowRoot)) roots.push(host.shadowRoot);
      }
    }
  }
  async function refresh(p) {
    if (p.refresh) return p.refresh;
    enableSemantics(p);
    p.refresh = (async () => {
      const bridge = globalThis[bridgeKey],
        data = await bridge?.controls(true);
      if (selection !== p || !data) return;
      p.rows = data.items;
      p.view = data.view;
      p.index = null;
      if (!p.ready && adapter && index(p, true)?.byId.size) {
        p.ready = true;
        tell(p, 'tracecode.picker-ready', { documentId });
      }
    })()
      .catch(() => {})
      .finally(() => {
        p.refresh = null;
      });
    return p.refresh;
  }
  function stop() {
    if (!selection) return;
    const p = selection;
    selection = null;
    clearInterval(p.poll);
    cancelAnimationFrame(p.frame);
    p.canvas.remove();
  }
  function selectionIds(ids) {
    return new Set(
      Array.isArray(ids)
        ? ids.filter((id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id))
        : [],
    );
  }
  function start(m, source) {
    stop();
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.setAttribute('data-tracecode-flet-selection', '');
    canvas.style.cssText =
      'position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;pointer-events:none!important;z-index:2147483647!important;';
    document.documentElement.append(canvas);
    const p = (selection = {
      key: m.key,
      origin: source,
      canvas,
      ids: selectionIds(m.ids),
      rows: [],
      multiple: !!m.multiple,
      view: null,
      point: null,
    });
    // Poll while inspecting so controls added by the application can be picked without reloading it.
    void refresh(p);
    p.poll = setInterval(() => void refresh(p), 1000);
    paint(p);
  }
  window.addEventListener('message', (e) => {
    if (e.source !== parent || e.origin !== origin || parent === window) return;
    const m = e.data;
    if (m?.type === 'tracecode.picker' && m.renderer === 'flet' && /^[0-9a-f-]{36}$/.test(m.key)) {
      start(m, e.origin);
      return;
    }
    if (m?.type === 'tracecode.picker-stop' && m.renderer === 'flet') {
      if (selection?.key === m.key) stop();
      if (!selection) parent.postMessage({ type: 'tracecode.picker-stopped', key: m.key }, origin);
      return;
    }
    if (!selection || m?.key !== selection.key) return;
    if (m.type === 'tracecode.selection') selection.ids = selectionIds(m.ids);
  });
  async function pick(p, item, shift) {
    if (!item || p.busy) return;
    p.busy = true;
    const view = p.view,
      sig = signature(item.row);
    try {
      await refresh(p);
      if (selection !== p) return;
      const row = p.rows.find((r) => r.id === item.row.id);
      if (!row || p.view !== view || signature(row) !== sig) {
        tell(p, 'tracecode.pick-help', {
          message: 'This item changed. Choose it again in the current view.',
        });
        return;
      }
      const map = index(p, true),
        fresh = map?.byId.get(item.key);
      if (!fresh || (p.point && hit(map, ...p.point)?.key !== item.key)) {
        tell(p, 'tracecode.pick-help', {
          message: 'This item moved. Choose it again in the current view.',
        });
        return;
      }
      const xy = corners(map, fresh),
        xs = xy.map((v) => v[0]),
        ys = xy.map((v) => v[1]);
      const box = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)].map(
        Math.round,
      );
      if (shift) p.multiple = true;
      const { file, line, hash } = row.source;
      tell(p, 'tracecode.picked', {
        id: item.key,
        multiple: p.multiple,
        src: {
          file,
          line,
          hash,
          column: 1,
          label: row.label,
          flet: {
            id: row.id,
            view,
            type: row.type,
            source: row.source,
            handlers: row.handlers,
            binding: row.binding,
          },
          appearance: { tag: row.type, viewport: [innerWidth, innerHeight], box, css: {}, rules: [] },
        },
      });
    } finally {
      p.busy = false;
    }
  }
  function keys(p, direction, cycle) {
    const map = index(p, true);
    if (!map) return;
    const visible = [];
    for (const item of map.byId.values()) {
      const pts = corners(map, item),
        x = (pts[0][0] + pts[2][0]) / 2,
        y = (pts[0][1] + pts[2][1]) / 2;
      if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && hit(map, x, y)?.key === item.key)
        visible.push({ item, x, y });
    }
    visible.sort((a, b) => a.y - b.y || a.x - b.x || b.item.depth - a.item.depth);
    const at = visible.findIndex((v) => v.item.key === p.keyboard),
      next = at < 0 ? (direction > 0 ? 0 : visible.length - 1) : at + direction;
    if (!visible.length || (!cycle && (next < 0 || next >= visible.length))) {
      tell(p, 'tracecode.pick-exit-keys');
      return;
    }
    const target = visible[(next + visible.length) % visible.length].item;
    p.point = null;
    p.keyboard = target.key;
    tell(p, 'tracecode.pick-focus', { label: target.row.label });
  }
  for (const type of [
    'pointermove',
    'pointerover',
    'pointerout',
    'pointerdown',
    'pointerup',
    'mousedown',
    'mouseup',
    'touchstart',
    'touchend',
    'click',
    'dblclick',
    'auxclick',
    'contextmenu',
    'keydown',
    'keyup',
  ]) {
    window.addEventListener(
      type,
      (e) => {
        if (type === 'keyup' && releaseKey === e.key) {
          releaseKey = null;
          e.stopImmediatePropagation();
          e.preventDefault();
          return;
        }
        const p = selection;
        if (!p || !e.isTrusted) return;
        e.stopImmediatePropagation();
        if (type === 'pointerout') {
          if (!e.relatedTarget) p.point = null;
          return;
        }
        if (type.startsWith('pointer') || type === 'click') p.point = [e.clientX, e.clientY];
        if (type === 'pointermove' || type === 'pointerover') return;
        // Cancel the gestures before Flutter's listener sees them. Allow touch's compatibility click.
        if (e.cancelable && !['touchstart', 'touchend', 'pointerdown', 'pointerup'].includes(type))
          e.preventDefault();
        if (type === 'click') {
          void pick(p, hit(index(p, true), e.clientX, e.clientY), e.shiftKey);
          return;
        }
        if (type !== 'keydown') return;
        if (e.key === 'Escape') {
          releaseKey = e.key;
          tell(p, 'tracecode.pick-cancelled');
          stop();
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && p.multiple) {
          releaseKey = e.key;
          tell(p, 'tracecode.pick-finish');
        } else if (
          e.key === 'Tab' ||
          ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(e.key)
        )
          keys(p, e.shiftKey || e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1, e.key !== 'Tab');
        else if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
          releaseKey = e.key;
          void pick(p, index(p, true)?.byId.get(p.keyboard), e.shiftKey);
        }
      },
      { capture: true, passive: false },
    );
  }
  window.addEventListener('pagehide', stop);
})();
