import { el, button } from '/dom.js';
export function createComparisonView() {
  const views = new Map();
  let side = 'both',
    mode = 'width',
    wrapper,
    scope,
    layout,
    revealOption,
    plane,
    slider,
    revealFooter,
    amount,
    sharedScale,
    position = 50,
    token = crypto.randomUUID(),
    linked = true;
  function fit(v) {
    if (!v.frame.isConnected || !v.port.clientWidth) return;
    const w = v.port.clientWidth,
      h = Math.max(160, v.port.clientHeight),
      aligned = side === 'reveal' ? [...views.values()] : [v],
      width = Math.max(
        240,
        Math.min(8192, ...aligned.map((item) => Math.max(item.width || w, item.docWidth || 0))),
      );
    const pageHeight =
      mode === 'page'
        ? Math.min(20000, Math.max(...aligned.map((item) => item.pageHeight || item.height)))
        : 0;
    const scale = Math.min(1, w / width, ...(pageHeight ? [h / pageHeight] : []));
    v.frame.style.width = width + 'px';
    v.frame.style.height = (pageHeight || Math.ceil(h / scale)) + 'px';
    v.frame.style.zoom = String(scale);
    v.frame.style.left = Math.max(0, (w - width * scale) / (2 * scale)) + 'px';
    v.size.textContent = Math.round(scale * 100) + '% · ' + width + ' px';
    if (side === 'reveal') sharedScale.textContent = v.size.textContent;
  }
  function reveal(value) {
    position = Math.max(0, Math.min(100, Math.round(value)));
    wrapper.style.setProperty('--reveal', position + '%');
    slider.value = String(position);
    amount.textContent = position + '% on left';
    const titles = ['left', 'right'].map(
      (key) => views.get(key)?.port.parentElement?.querySelector('header strong')?.textContent || key,
    );
    slider.setAttribute(
      'aria-valuetext',
      titles[0] + ' ' + position + ' percent, ' + titles[1] + ' ' + (100 - position) + ' percent',
    );
    for (const v of views.values()) {
      const covered = side === 'reveal' && (v.name === 'left' ? position === 0 : position === 100);
      v.port.inert = covered;
      v.port.tabIndex = covered ? -1 : 0;
    }
  }
  function readPosition() {
    const first = views.get('left');
    if (linked && first)
      first.frame.contentWindow?.postMessage(
        { type: 'tracecode.compare-read-position', token },
        first.origin,
      );
  }
  function revealControl() {
    plane = el('div', 'reveal-plane');
    const divider = el('div', 'reveal-divider'),
      grip = el('span', 'reveal-grip', '↔');
    grip.setAttribute('aria-hidden', 'true');
    slider = el('input', 'reveal-input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '1';
    slider.setAttribute('aria-label', 'Version reveal');
    slider.oninput = () => reveal(Number(slider.value));
    function move(e) {
      const rect = plane.getBoundingClientRect();
      if (rect.width) reveal((100 * (e.clientX - rect.left)) / rect.width);
    }
    divider.onpointerdown = (e) => {
      if (e.button !== 0 || !e.isPrimary) return;
      e.preventDefault();
      slider.focus({ preventScroll: true });
      plane.classList.add('dragging');
      divider.setPointerCapture(e.pointerId);
      move(e);
    };
    divider.onpointermove = (e) => {
      if (divider.hasPointerCapture(e.pointerId)) move(e);
    };
    divider.onpointerup = (e) => {
      if (divider.hasPointerCapture(e.pointerId)) {
        move(e);
        divider.releasePointerCapture(e.pointerId);
      }
    };
    divider.onlostpointercapture = () => plane.classList.remove('dragging');
    divider.append(grip);
    plane.append(divider);
    revealFooter = el('div', 'reveal-footer');
    const label = el('label', '', 'Reveal');
    amount = el('span', 'reveal-amount');
    sharedScale = el('small', 'reveal-scale');
    label.append(slider);
    revealFooter.append(label, amount, sharedScale);
    wrapper.append(plane, revealFooter);
  }
  function paint() {
    if (!wrapper) return;
    const canReveal = ['left', 'right'].every((key) => views.get(key)?.frame.isConnected);
    revealOption.disabled = !canReveal;
    if (!canReveal && side === 'reveal') side = layout.value = 'both';
    wrapper.dataset.focusSide = side;
    plane.hidden = revealFooter.hidden = side !== 'reveal';
    reveal(position);
    for (const v of views.values()) fit(v);
  }
  function clear() {
    for (const v of views.values()) v.resize.disconnect();
    views.clear();
    wrapper = null;
    scope = null;
    side = 'both';
    position = 50;
    plane = slider = revealFooter = amount = sharedScale = layout = revealOption = null;
    mode = 'width';
    linked = true;
    token = crypto.randomUUID();
  }
  function controls(host) {
    wrapper = host;
    scope = el('div', 'comparison-view-tools');
    layout = el('select');
    const sizing = el('select');
    layout.setAttribute('aria-label', 'Comparison layout');
    sizing.setAttribute('aria-label', 'Preview scale');
    for (const [id, text] of [
      ['both', 'Side by side'],
      ['reveal', 'Slide to compare'],
      ['left', 'Left version only'],
      ['right', 'Right version only'],
    ])
      layout.add(new Option(text, id));
    revealOption = layout.querySelector('[value="reveal"]');
    revealControl();
    for (const [id, text] of [
      ['width', 'Fit page width'],
      ['page', 'Fit whole page'],
    ])
      sizing.add(new Option(text, id));
    layout.onchange = () => {
      side = layout.value;
      paint();
      if (side === 'reveal') readPosition();
    };
    sizing.onchange = () => {
      mode = sizing.value;
      paint();
    };
    const label = el('label', 'compare-linked'),
      check = el('input');
    check.type = 'checkbox';
    check.checked = true;
    check.onchange = () => {
      linked = check.checked;
      if (side === 'reveal') readPosition();
    };
    label.append(check, document.createTextNode('Scroll together'));
    scope.append(layout, sizing, label);
    paint();
    return scope;
  }
  function unregister(name) {
    views.get(name)?.resize.disconnect();
    views.delete(name);
  }
  function register(name, port, frame, measured) {
    unregister(name);
    const size = el('small', 'preview-scale'),
      v = {
        name,
        port,
        frame,
        size,
        width: measured?.[0] || null,
        height: measured?.[1] || Math.min(1080, Math.max(600, innerHeight - 80)),
        origin: new URL(frame.src).origin,
      };
    views.set(name, v);
    port.classList.add('fitted-viewport');
    port.append(frame);
    port.after(size);
    frame.onload = () => {
      v.requiredWidth = v.docWidth = v.pageHeight = 0;
      fit(v);
      frame.contentWindow.postMessage({ type: 'tracecode.compare-subscribe', token }, v.origin);
    };
    v.resize = new ResizeObserver(() => fit(v));
    v.resize.observe(port);
    paint();
  }
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m?.token !== token || !wrapper?.isConnected) return;
    const v = [...views.values()].find(
      (v) => v.frame.contentWindow === e.source && v.origin === e.origin,
    );
    if (!v) return;
    if (
      m.type === 'tracecode.compare-size' &&
      Number.isFinite(m.width) &&
      Number.isFinite(m.height) &&
      m.width > 0 &&
      m.height > 0
    ) {
      // A scaled Windows scrollbar takes space inside the document viewport.
      // Only add its measured width to an independently observed overflow.
      if (m.overflow) v.requiredWidth = Math.max(v.requiredWidth || 0, m.width);
      if (v.requiredWidth) {
        const gutter = Number.isFinite(m.gutter) ? Math.max(0, Math.min(256, m.gutter)) : 0;
        v.docWidth = Math.max(v.docWidth || 0, v.requiredWidth + gutter);
      }
      if (mode === 'width' || !v.pageHeight) v.pageHeight = m.height;
      if (side === 'reveal') {
        for (const other of views.values()) fit(other);
      } else fit(v);
    } else if (
      m.type === 'tracecode.compare-scroll' &&
      linked &&
      (side === 'both' || side === 'reveal') &&
      Number.isFinite(m.ratio)
    ) {
      for (const other of views.values())
        if (other !== v)
          other.frame.contentWindow.postMessage(
            {
              type: 'tracecode.compare-position',
              ratio: Math.max(0, Math.min(1, m.ratio)),
              ...(side === 'reveal' && Number.isFinite(m.offset) ? { offset: m.offset } : {}),
              token,
            },
            other.origin,
          );
    }
  });
  return { controls, register, unregister, paint, clear };
}
export function restoreDialog({ project, version, call, completed }) {
  const dialog = el('dialog', 'restore-version-dialog'),
    title = el('h2', '', 'Restore version ' + version + '?'),
    desc = el('p'),
    summary = el('p', 'restore-summary'),
    files = el('details'),
    status = el('p', 'subtle'),
    actions = el('div', 'restore-actions');
  const trigger = document.activeElement;
  dialog.setAttribute('aria-label', 'Restore version ' + version);
  status.setAttribute('role', 'status');
  const cancel = button('Cancel', () => dialog.close(), 'quiet'),
    apply = button(
      'Restore working folder',
      async () => {
        if (!plan || busy) return;
        busy = true;
        apply.disabled = cancel.disabled = true;
        status.textContent = 'Restoring and verifying the working folder…';
        try {
          const r = await call('versionRestoreApply', { project, token: plan.token });
          dialog.close();
          await completed(r);
        } catch (e) {
          status.textContent = e.message;
          apply.hidden = true;
          if (dialog.open)
            actions.prepend(
              button(
                'Review current files',
                () => {
                  dialog.close();
                  restoreDialog({ project, version, call, completed });
                },
                'quiet',
              ),
            );
        } finally {
          busy = false;
          cancel.disabled = false;
        }
      },
      'primary',
    );
  let plan,
    busy = false;
  apply.disabled = true;
  desc.textContent = 'Checking the current working folder…';
  files.hidden = true;
  actions.append(cancel, apply);
  dialog.append(title, desc, summary, files, status, actions);
  document.body.append(dialog);
  dialog.addEventListener('cancel', (e) => {
    if (busy) e.preventDefault();
  });
  dialog.addEventListener(
    'close',
    () => {
      dialog.remove();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    },
    { once: true },
  );
  dialog.showModal();
  cancel.focus();
  if (window.tracecodeDirty) {
    desc.textContent = 'Save or discard the open source edit before restoring.';
    apply.hidden = true;
    return;
  }
  call('versionRestorePlan', { project, version })
    .then((p) => {
      if (!dialog.open) return;
      plan = p;
      desc.textContent = p.count
        ? 'Your current working files are saved as version ' +
          p.base +
          '. You can restore that version later.'
        : 'The working folder already matches this version.';
      if (p.count) {
        summary.textContent = [
          p.counts.edited + ' edited',
          p.counts.added + ' added',
          p.counts.removed + ' removed',
        ].join(' · ');
        files.hidden = false;
        files.append(el('summary', '', 'Affected files (' + p.count + ')'));
        const ul = el('ul');
        for (const f of p.files) ul.append(el('li', '', f));
        files.append(ul);
        if (p.count > p.files.length)
          files.append(el('p', 'subtle', 'Showing the first ' + p.files.length + ' paths.'));
        apply.disabled = false;
      } else apply.hidden = true;
    })
    .catch((e) => {
      if (dialog.open) {
        desc.textContent = e.message;
        apply.hidden = true;
      }
    });
}
