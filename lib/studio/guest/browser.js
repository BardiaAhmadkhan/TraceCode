(() => {
  const nativeFetch = window.fetch.bind(window),
    listen = EventTarget.prototype.addEventListener,
    remove = EventTarget.prototype.removeEventListener;
  const events = new WeakMap(),
    wrappers = new WeakMap();
  const sid = (n) =>
    Array.from(crypto.getRandomValues(new Uint8Array(n)), (v) => v.toString(16).padStart(2, '0')).join(
      '',
    );
  const instance = sid(16);
  const now = () =>
    String(BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000)) * 1000n);
  const attr = (key, value) => ({
    key,
    value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
  });
  const source = (file, line, column, symbol, hash) => [
    attr('code.file.path', file),
    attr('code.line.number', Number(line)),
    attr('code.column.number', Number(column) || 1),
    ...(symbol ? [attr('code.function.name', symbol)] : []),
    attr('tracecode.source.sha256', hash ?? ''),
  ];
  const flet = window[Symbol.for('tracecode.flet')];
  let active, workflow, lastClick;
  const receipts = new Map();
  const editing = new WeakMap(),
    rootsInFlight = new Set(),
    pendingRequests = new Map(),
    tracked = new Set(['click', 'input', 'change', 'submit']);
  let management = location.ancestorOrigins?.[0];
  function tell(type, extra = {}) {
    if (window !== parent && window[Symbol.for('tracecode.preview.parent')](management))
      parent.postMessage({ type, ...extra }, management);
  }
  listen.call(window, 'message', async (e) => {
    if (
      window === parent ||
      e.source !== parent ||
      !window[Symbol.for('tracecode.preview.parent')](e.origin) ||
      (management && e.origin !== management)
    )
      return;
    management = e.origin;
    const m = e.data;
    if (m?.type === 'tracecode.span-receipt' && Array.isArray(m.ids)) {
      for (const id of m.ids) receipts.get(id)?.();
      return;
    }
    if (
      m?.type === 'tracecode.workflow-start' &&
      typeof m.id === 'string' &&
      /^[a-f0-9-]{36}$/.test(m.id)
    ) {
      workflow = m.id;
      flet?.start(workflow);
      tell('tracecode.workflow-ready', { id: workflow });
    } else if (m?.type === 'tracecode.workflow-stop' && workflow === m.id) {
      workflow = null;
      lastClick = null;
      let timer;
      const requests = [...pendingRequests.values()].filter((r) => r.id === m.id);
      try {
        const complete = await Promise.race([
          Promise.all([flet?.stop(), ...rootsInFlight, ...requests.map((r) => r.wait)]).then(
            ([ok]) => ok !== false,
          ),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), 8000);
          }),
        ]);
        if (!complete) tell('tracecode.workflow-gap', { id: m.id });
      } finally {
        clearTimeout(timer);
        for (const r of requests) pendingRequests.delete(r.key);
      }
      tell('tracecode.workflow-drained', { id: m.id });
    }
  });
  if (management) tell('tracecode.workflow-document');
  else if (window !== parent) parent.postMessage({ type: 'tracecode.workflow-document' }, '*');
  // The embedded preview has one browsing surface. Keep local new-tab links
  // usable there while preserving handlers that intentionally cancel navigation.
  listen.call(window, 'click', (e) => {
    if (
      window === parent ||
      !e.isTrusted ||
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey
    )
      return;
    const link = e.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (
      !link ||
      link.target.toLowerCase() !== '_blank' ||
      link.hasAttribute('download') ||
      !link.hasAttribute('href')
    )
      return;
    const url = new URL(link.href);
    if (url.origin !== location.origin) return;
    const original = link.target;
    link.target = '_self';
    setTimeout(() => {
      if (link.target === '_self') link.target = original;
    }, 0);
  });
  function stepLabel(el, verb) {
    const control =
      el.closest('button,a,summary,input,select,textarea,form,[role=button],[role=tab],[role=link]') ??
      el;
    let label = control.getAttribute('aria-label') || control.labels?.[0]?.textContent;
    if (!label && control.getAttribute('aria-labelledby'))
      label = control
        .getAttribute('aria-labelledby')
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
    if (!label && control.localName === 'summary')
      label = control.querySelector('h1,h2,h3,h4,h5,h6')?.textContent;
    if (!label && control.matches('input,select,textarea'))
      label = control.closest('fieldset')?.querySelector(':scope > legend')?.textContent;
    if (
      !label &&
      control.matches('button,a,summary,[role=button],[role=tab],[role=link]') &&
      !control.isContentEditable
    )
      label = control.textContent;
    if (!label)
      label = control.getAttribute('title') || control.getAttribute('name') || control.localName;
    return verb + ' ' + String(label).replace(/\s+/g, ' ').trim().slice(0, 85);
  }
  globalThis[Symbol.for('tracecode.studio.context')] = () => active;
  globalThis[Symbol.for('tracecode.studio.bindFetch')] = (ctx, fn) =>
    ctx && fn === window.fetch
      ? function (...args) {
          return within(ctx, fn, window, args);
        }
      : fn;
  function emit(span, announce = false) {
    if (window !== parent && window[Symbol.for('tracecode.preview.parent')](management)) {
      if (announce) {
        const settled = new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            receipts.delete(span.traceId);
            resolve();
          };
          const id = workflow;
          const timer = setTimeout(() => {
            if (id) tell('tracecode.workflow-gap', { id });
            done();
          }, 3500);
          receipts.set(span.traceId, done);
        });
        rootsInFlight.add(settled);
        settled.finally(() => rootsInFlight.delete(settled));
      }
      tell('tracecode.preview-span', { span: { ...span, instance } });
      return;
    }
    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              attr('service.name', 'project.browser'),
              attr('service.instance.id', instance),
            ],
          },
          scopeSpans: [{ spans: [span] }],
        },
      ],
    };
    const pending = nativeFetch('/.tracecode/spans', {
      keepalive: announce,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then((r) => {
        if (announce && r.ok)
          parent.postMessage({ type: 'tracecode.interaction', traceId: span.traceId }, '*');
      })
      .catch(() => {});
    if (announce && workflow) {
      rootsInFlight.add(pending);
      pending.finally(() => rootsInFlight.delete(pending));
    }
  }
  function context(e) {
    if (flet?.active) return;
    if (!e || !tracked.has(e.type) || (!workflow && e.type !== 'click')) return active;
    if (!e.isTrusted) return active;
    if (events.has(e)) return events.get(e);
    const el = e.composedPath().find((n) => n?.nodeType === 1);
    if (!el) return;
    const field = el.closest('input,select,textarea,[contenteditable=true]');
    const form = el.closest('form');
    const repeat = workflow && (e.type === 'input' || e.type === 'change') && editing.get(field);
    if (repeat && repeat.workflow === workflow) {
      events.set(e, repeat);
      return repeat;
    }
    if (
      workflow &&
      lastClick &&
      lastClick.flow === workflow &&
      performance.now() - lastClick.time < 350 &&
      ((e.type === 'submit' && form && lastClick.form === form) ||
        (field && field === lastClick.field && (e.type !== 'click' || lastClick.label)))
    ) {
      events.set(e, lastClick.ctx);
      return lastClick.ctx;
    }
    const owner = el.closest('[data-tracecode-file]'),
      d = owner?.dataset;
    const c = { traceId: sid(16), spanId: sid(8), count: 0 };
    events.set(e, c);
    c.workflow = workflow;
    if (workflow && e.type === 'input' && field) {
      editing.set(field, c);
      c.editEntries = new Set();
    }
    if (workflow && e.type === 'click') {
      const label = el.closest('label');
      lastClick = {
        ctx: c,
        flow: workflow,
        time: performance.now(),
        form,
        field: field || label?.control,
        label: !!label && !field,
      };
    }
    const verb =
      e.type === 'input' && field?.matches('select,input[type=checkbox],input[type=radio]')
        ? 'Change'
        : { click: 'Click', input: 'Edit', change: 'Change', submit: 'Submit' }[e.type];
    const label = stepLabel(el, verb);
    const feature = el.closest('[data-tracecode-feature]')?.dataset.tracecodeFeature;
    const at = now();
    const location = d
      ? source(d.tracecodeFile, d.tracecodeLine, d.tracecodeColumn, d.tracecodeSymbol, d.tracecodeHash)
      : [];
    emit(
      {
        traceId: c.traceId,
        spanId: c.spanId,
        name: verb + ' ' + el.localName,
        kind: 1,
        startTimeUnixNano: at,
        endTimeUnixNano: at,
        attributes: [
          attr('tracecode.layer', 'ui'),
          ...(feature ? [attr('tracecode.feature', feature)] : []),
          attr('tracecode.ui.action', label),
          ...(workflow
            ? [attr('tracecode.workflow.id', workflow), attr('tracecode.workflow.step', label)]
            : []),
          ...(owner === el ? location : []),
        ],
      },
      true,
    );
    if (owner && owner !== el)
      emit({
        traceId: c.traceId,
        spanId: sid(8),
        parentSpanId: c.spanId,
        name: 'Annotated ancestor ' + owner.localName,
        kind: 1,
        startTimeUnixNano: at,
        endTimeUnixNano: at,
        attributes: [attr('tracecode.layer', 'ui'), ...location],
      });
    return c;
  }
  function within(c, fn, self, args) {
    const old = active;
    active = c;
    try {
      return Reflect.apply(fn, self, args);
    } finally {
      active = old;
    }
  }
  globalThis[Symbol.for('tracecode.studio.inline')] = (event, fn, self) =>
    within(context(event), fn, self, [event]);
  for (const type of tracked) listen.call(window, type, context, true);
  listen.call(window, 'focusout', (e) => editing.delete(e.target), true);
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (
      !tracked.has(type) ||
      !listener ||
      (typeof listener !== 'function' && typeof listener !== 'object')
    )
      return listen.call(this, type, listener, options);
    let fn = wrappers.get(listener);
    if (!fn) {
      fn = function (event) {
        return typeof listener === 'function'
          ? within(context(event), listener, this, [event])
          : within(context(event), listener.handleEvent, listener, [event]);
      };
      wrappers.set(listener, fn);
    }
    return listen.call(this, type, fn, options);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, options) {
    return remove.call(this, type, tracked.has(type) && fn ? (wrappers.get(fn) ?? fn) : fn, options);
  };
  for (const prototype of [
    HTMLElement.prototype,
    SVGElement.prototype,
    Document.prototype,
    Window.prototype,
  ]) {
    for (const eventType of tracked) {
      const property = 'on' + eventType;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
      if (!descriptor?.configurable || !descriptor.set) continue;
      const originals = new WeakMap();
      Object.defineProperty(prototype, property, {
        ...descriptor,
        get() {
          const bound = descriptor.get.call(this);
          return originals.get(bound) ?? bound;
        },
        set(fn) {
          if (typeof fn !== 'function') return descriptor.set.call(this, fn);
          const wrapped = function (e) {
            return within(context(e), fn, this, [e]);
          };
          originals.set(wrapped, fn);
          return descriptor.set.call(this, wrapped);
        },
      });
    }
  }
  for (const key of ['setTimeout', 'queueMicrotask', 'requestAnimationFrame']) {
    const original = window[key];
    if (!original) continue;
    window[key] = function (callback, ...args) {
      const c = active;
      return original.call(
        window,
        c && typeof callback === 'function'
          ? function (...a) {
              return within(c, callback, this, a);
            }
          : callback,
        ...args,
      );
    };
  }
  globalThis[Symbol.for('tracecode.studio.entry')] = (entry) => {
    if (!active || active.count >= 96) return;
    if (active.editEntries) {
      const key = entry[0] + '\\0' + entry[1] + ':' + entry[2];
      if (active.editEntries.has(key)) return;
      active.editEntries.add(key);
    }
    active.count++;
    const [file, line, column, name, hash] = entry,
      at = now();
    emit({
      traceId: active.traceId,
      spanId: sid(8),
      parentSpanId: active.spanId,
      name: 'Entered ' + name,
      kind: 1,
      startTimeUnixNano: at,
      endTimeUnixNano: at,
      attributes: [attr('tracecode.layer', 'ui'), ...source(file, line, column, name, hash)],
    });
  };
  function beginRequest(c, method) {
    const span = {
      traceId: c.traceId,
      spanId: sid(8),
      parentSpanId: c.spanId,
      name: String(method).toUpperCase() + ' request',
      kind: 3,
      startTimeUnixNano: now(),
      attributes: [attr('tracecode.layer', 'http')],
    };
    if (c.workflow && c.workflow === workflow) {
      const item = { id: c.workflow, key: span.spanId };
      item.wait = new Promise((resolve) => {
        item.resolve = resolve;
      });
      pendingRequests.set(span.spanId, item);
    }
    return span;
  }
  function end(span, code) {
    if (code > 0) span.attributes.push(attr('http.response.status_code', code));
    emit({ ...span, endTimeUnixNano: now(), status: { code: code === 0 || code >= 400 ? 2 : 0 } });
    pendingRequests.get(span.spanId)?.resolve();
    pendingRequests.delete(span.spanId);
  }
  const serviceRoutes = (() => {
    try {
      return JSON.parse(decodeURIComponent(document.currentScript?.dataset.serviceRoutes ?? ''));
    } catch {
      return [];
    }
  })();
  function serviceUrl(input) {
    if (!serviceRoutes.length) return;
    let url;
    try {
      url = new URL(input instanceof Request ? input.url : input, location.href);
    } catch {
      return;
    }
    if (url.username || url.password || url.pathname.startsWith('/.tracecode')) return;
    const matches = serviceRoutes.filter(
      (r) =>
        (r.relative ? url.origin === location.origin : url.origin === r.origin) &&
        (!r.prefix || url.pathname === r.prefix || url.pathname.startsWith(r.prefix + '/')),
    );
    if (!matches.length) return;
    const longest = Math.max(...matches.map((r) => r.prefix.length));
    const outputs = new Set(
      matches
        .filter((r) => r.prefix.length === longest)
        .map((r) => {
          const path = (r.upstream ?? r.prefix) + url.pathname.slice(r.prefix.length) || '/';
          if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/.tracecode'))
            return null;
          return r.key ? '/.tracecode/services/' + r.key + path : '/.tracecode/service' + path;
        }),
    );
    if (outputs.size === 1 && !outputs.has(null)) return location.origin + [...outputs][0] + url.search;
    return location.origin + '/.tracecode/services/unassigned/';
  }
  globalThis[Symbol.for('tracecode.preview.service-url')] = serviceUrl;
  async function retargetRequest(url, input, init) {
    const original = new Request(input, init);
    const options = {
      method: original.method,
      headers: original.headers,
      signal: original.signal,
      credentials:
        original.credentials === 'same-origin' && new URL(original.url).origin !== location.origin
          ? 'omit'
          : original.credentials,
      cache: original.cache,
      redirect: original.redirect,
      referrer: original.referrer,
      referrerPolicy: original.referrerPolicy,
      integrity: original.integrity,
      keepalive: original.keepalive,
      mode: original.mode,
    };
    if (original.body) {
      // Passing a Request as RequestInit promotes even a string body to a streaming
      // upload, which Chromium cannot send over the preview's HTTP/1 connection.
      const reader = original.body.getReader(),
        parts = [];
      let bytes = 0;
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      original.signal.addEventListener('abort', cancel, { once: true });
      try {
        for (;;) {
          original.signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 4 * 1024 * 1024) {
            cancel();
            throw new RangeError('Project service request exceeds 4 MiB.');
          }
          parts.push(value);
        }
        original.signal.throwIfAborted();
        options.body = new Blob(parts);
      } finally {
        original.signal.removeEventListener('abort', cancel);
        reader.releaseLock();
      }
    }
    return new Request(url, options);
  }
  const packageUrl = window[Symbol.for('tracecode.studio.package-url')];
  function packageRead(input, method) {
    if (!packageUrl || !/^(GET|HEAD)$/i.test(method)) return;
    return packageUrl(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
  }
  window.fetch = async function (input, init) {
    const local =
      serviceUrl(input) ??
      packageRead(input, init?.method ?? (input instanceof Request ? input.method : 'GET'));
    if (local) {
      if (input instanceof Request) {
        input = await retargetRequest(local, input, init);
        init = undefined;
      } else {
        if (
          new URL(input, location.href).origin !== location.origin &&
          (init?.credentials ?? 'same-origin') === 'same-origin'
        )
          init = { ...init, credentials: 'omit' };
        input = local;
      }
    }
    const c = active;
    if (!c) return nativeFetch(input, init);
    const req = new Request(input instanceof Request ? input : new URL(input, location.href), init);
    if (new URL(req.url).origin !== location.origin || req.headers.has('traceparent'))
      return nativeFetch(req);
    const span = beginRequest(c, req.method),
      headers = new Headers(req.headers);
    headers.set('traceparent', '00-' + span.traceId + '-' + span.spanId + '-01');
    try {
      const result = await nativeFetch(new Request(req, { headers }));
      end(span, result.status);
      return result;
    } catch (e) {
      end(span, 0);
      throw e;
    }
  };
  const xhr = new WeakMap(),
    open = XMLHttpRequest.prototype.open,
    send = XMLHttpRequest.prototype.send,
    set = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    const local = serviceUrl(url) ?? packageRead(url, method);
    const cross = !!local && new URL(url, location.href).origin !== location.origin;
    url = local ?? url;
    const result = open.call(this, method, url, ...args);
    xhr.set(this, { method, url: new URL(url, location.href), cross });
    return result;
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (name.toLowerCase() === 'traceparent' && xhr.has(this)) xhr.get(this).explicit = true;
    return set.call(this, name, value);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const info = xhr.get(this);
    if (info?.cross && !this.withCredentials) set.call(this, 'x-tracecode-omit-credentials', '1');
    if (!active || info?.url.origin !== location.origin || info.explicit) return send.apply(this, args);
    const span = beginRequest(active, info.method);
    let sent = false;
    const finish = (code) => {
      if (sent) return;
      sent = true;
      end(span, code);
    };
    try {
      set.call(this, 'traceparent', '00-' + span.traceId + '-' + span.spanId + '-01');
      listen.call(this, 'loadend', () => finish(this.status), { once: true });
      return send.apply(this, args);
    } catch (e) {
      finish(0);
      throw e;
    }
  };
})();
