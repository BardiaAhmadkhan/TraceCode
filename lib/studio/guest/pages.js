(() => {
  const parentOrigin = location.ancestorOrigins?.[0];
  let manager = window[Symbol.for('tracecode.preview.parent')](parentOrigin) ? parentOrigin : null;
  const address = window[Symbol.for('tracecode.preview.page-address')];
  if (window === parent || !address) return;
  const send = (type, fields) => {
    if (manager) parent.postMessage({ type, ...fields }, manager);
  };
  const documentId = crypto.randomUUID(),
    denied = Number(document.currentScript?.dataset.pageStatus) || 0;
  let last = '',
    timer;
  const requests = new Map();
  function gate() {
    const candidates = document.querySelectorAll('input[type=password],input[autocomplete]');
    for (const input of candidates) {
      if (!input.getClientRects().length || input.disabled) continue;
      const type = input.autocomplete.toLowerCase().split(/\s+/).at(-1);
      if (
        input.type === 'password' ||
        ['username', 'webauthn', 'current-password', 'new-password', 'one-time-code'].includes(type)
      )
        return true;
    }
    return false;
  }
  function report(force = false) {
    const route = address(location.pathname + location.search + location.hash);
    const access = gate();
    const stamp = JSON.stringify([route, access]);
    if (force || last !== stamp) {
      last = stamp;
      send('tracecode.page-location', { route, access, denied, documentId });
    }
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => report(), 80);
  }
  addEventListener('click', (e) => {
    if (e.isTrusted) schedule();
    if (
      !manager ||
      !e.isTrusted ||
      e.defaultPrevented ||
      e.button !== 0 ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      e.shiftKey
    )
      return;
    const a = e.composedPath().find((n) => n instanceof HTMLAnchorElement);
    if (a && !a.hasAttribute('download')) {
      const url = new URL(a.href, document.baseURI);
      if (['http:', 'https:'].includes(url.protocol) && url.origin !== location.origin) {
        const dest = window[Symbol.for('tracecode.preview.service-url')]?.(url.href);
        if (dest && !dest.endsWith('/unassigned/')) {
          const was = a.getAttribute('href');
          a.href = dest + url.hash;
          setTimeout(() => {
            if (a.href === dest + url.hash) a.setAttribute('href', was);
          }, 0);
        } else {
          e.preventDefault();
          send('tracecode.page-external', {});
        }
        return;
      }
      const route = destination(a);
      if (route) send('tracecode.page-intent', { route });
    }
  });
  addEventListener('submit', (event) => {
    if (
      !manager ||
      !event.isTrusted ||
      event.defaultPrevented ||
      !(event.target instanceof HTMLFormElement)
    )
      return;
    const form = event.target,
      button = event.submitter;
    const url = new URL(
      button?.getAttribute('formaction') ?? form.getAttribute('action') ?? location.href,
      document.baseURI,
    );
    // Project submit handlers may legitimately implement their own local flow.
    // The gateway's form-action policy reports an actual external submission.
    if (url.origin !== location.origin) return;
    const owner = button?.hasAttribute('formtarget') ? button : form;
    const attribute = owner === form ? 'target' : 'formtarget',
      original = owner.getAttribute(attribute);
    if (original?.toLowerCase() === '_blank') {
      owner.setAttribute(attribute, '_self');
      setTimeout(() => {
        if (owner.getAttribute(attribute) === '_self') owner.setAttribute(attribute, original);
      }, 0);
    }
  });
  addEventListener('securitypolicyviolation', (e) => {
    if (manager && ['form-action', 'navigate-to'].includes(e.effectiveDirective))
      send('tracecode.page-external', {});
  });
  function start() {
    report(true);
    const observer = new MutationObserver((changes) => {
      if (
        changes.some(
          (c) =>
            c.type === 'attributes' ||
            [...c.addedNodes, ...c.removedNodes].some(
              (n) => n.nodeType === 1 && (n.matches('input,form') || n.querySelector('input,form')),
            ),
        )
      )
        schedule();
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['type', 'autocomplete', 'hidden'],
    });
    addEventListener('pagehide', () => observer.disconnect(), { once: true });
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', start, { once: true });
  else start();
  addEventListener('pageshow', (e) => {
    if (e.persisted) start();
    else report(true);
  });
  addEventListener('focusin', schedule);
  addEventListener('toggle', schedule, true);
  addEventListener('popstate', schedule);
  addEventListener('hashchange', schedule);
  if (window.navigation) window.navigation.addEventListener('currententrychange', schedule);
  else
    for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      history[method] = function (...args) {
        const result = Reflect.apply(original, this, args);
        schedule();
        return result;
      };
    }
  function destination(link) {
    try {
      if (
        link.hasAttribute('download') ||
        !link.getAttribute('href') ||
        link.closest('[inert],[hidden],[aria-hidden="true"],[aria-disabled="true"]') ||
        !link.getClientRects().length ||
        getComputedStyle(link).visibility !== 'visible'
      )
        return null;
      const u = new URL(link.href, document.baseURI);
      if (u.origin !== location.origin || u.username || u.password) return null;
      if (/\.(?:js|css|json|xml|png|webp|svg|jpe?g|mp[34]|pdf|zip|wasm|avif|woff2?)$/i.test(u.pathname))
        return null;
      return address(u.pathname + u.search + u.hash);
    } catch {
      return null;
    }
  }
  function viewControl(n) {
    if (
      !n?.isConnected ||
      n.matches(':disabled,[aria-disabled="true"]') ||
      n.closest('[inert],[hidden],[aria-hidden="true"]') ||
      !n.getClientRects().length
    )
      return;
    if (
      !n.matches('[role="tab"],details>summary') ||
      n.matches('input,textarea,select,[contenteditable]') ||
      n.querySelector('input,textarea,select,[contenteditable]')
    )
      return;
    if (n instanceof HTMLButtonElement && n.form && n.type === 'submit') return;
    if (n.matches('a[href]') && !destination(n)) return;
    const label = (n.getAttribute('aria-label') || n.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    if (!label || /@|[\w-]{32,}|\b\d{6,}\b/.test(label)) return;
    return { label, selected: n.matches('[aria-selected="true"],details[open]>summary') };
  }
  addEventListener('message', (e) => {
    if (
      e.source !== parent ||
      !window[Symbol.for('tracecode.preview.parent')](e.origin) ||
      (manager && e.origin !== manager)
    )
      return;
    manager = e.origin;
    const m = e.data;
    if (m?.type === 'tracecode.page-status' || m?.type === 'tracecode.studio-ready') {
      report(true);
      return;
    }
    if (m?.type === 'tracecode.page-list') {
      if (typeof m.query !== 'string' || !/^[-a-f0-9]{36}$/.test(m.query)) return;
      if (!requests.has(m.query)) {
        if (requests.size >= 4) requests.delete(requests.keys().next().value);
        requests.set(m.query, new Map());
      }
      const choices = [],
        controls = [],
        seen = new Set(),
        next = requests.get(m.query);
      const q = typeof m.filter === 'string' ? m.filter.slice(0, 120).toLowerCase() : '';
      const offset = Number.isSafeInteger(m.offset) && m.offset >= 0 ? m.offset : 0;
      for (const link of document.links) {
        const route = destination(link);
        if (!route || seen.has(route) || !route.toLowerCase().includes(q)) continue;
        seen.add(route);
        if (seen.size <= offset || choices.length >= 60) continue;
        const key = crypto.randomUUID();
        next.set(key, link);
        choices.push({ route, key });
      }
      if (!offset)
        for (const el of document.querySelectorAll('[role="tab"],details>summary')) {
          const info = viewControl(el);
          if (!info || !info.label.toLowerCase().includes(q)) continue;
          const key = crypto.randomUUID();
          next.set(key, el);
          controls.push({ ...info, key });
          if (controls.length >= 60) break;
        }
      send('tracecode.page-links', {
        choices,
        controls,
        total: seen.size,
        offset,
        query: m.query,
        documentId,
      });
      return;
    }
    if (m?.type === 'tracecode.page-control') {
      const control = requests.get(m.query)?.get(m.key);
      const info = viewControl(control);
      if (info && info.label === m.label && m.documentId === documentId) {
        control.focus();
        control.click();
      } else send('tracecode.page-stale', {});
      return;
    }
    if (m?.type === 'tracecode.page-open') {
      if (m.key) {
        const link = requests.get(m.query)?.get(m.key);
        if (m.documentId !== documentId || !link?.isConnected || destination(link) !== m.route) {
          report(true);
          send('tracecode.page-stale', {});
          return;
        }
        const target = link.getAttribute('target');
        if (target) link.setAttribute('target', '_self');
        try {
          link.click();
        } finally {
          if (target) link.setAttribute('target', target);
        }
        return;
      }
      const route = address(m.route);
      if (route && route === m.route) location.assign(route);
    }
  });
})();
