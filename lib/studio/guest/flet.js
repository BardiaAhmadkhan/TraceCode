// The server advertises this adapter before the iframe sends any inspector messages.
(() => {
  // Leave the renderer before its server stops. Flutter would otherwise reconnect
  // to the just-closed socket while the Studio is switching projects.
  const lifetime = new EventSource('/.tracecode/view-lifetime');
  lifetime.addEventListener('retiring', (e) => {
    if (!/^[a-f0-9]{24}$/.test(e.data)) return;
    lifetime.close();
    location.replace('/.tracecode/closed?view=' + e.data);
  });
  window.addEventListener('pagehide', () => lifetime.close(), { once: true });
  const Native = window.WebSocket,
    pending = new Map(),
    receipts = new Set(),
    catalogs = new Map();
  let socket,
    view,
    workflow,
    missing = false;
  const management = location.ancestorOrigins?.[0];
  const tell = (type, more = {}) => {
    if (parent !== window && window[Symbol.for('tracecode.preview.parent')](management))
      parent.postMessage({ type, ...more }, management);
  };
  const id = () => crypto.randomUUID().replaceAll('-', '');
  const actions = new Set([
    'click',
    'long_press',
    'change',
    'submit',
    'select',
    'tap',
    'double_tap',
    'dismiss',
  ]);
  function send(ws, message) {
    Native.prototype.send.call(ws, JSON.stringify({ tracecodeInspector: message }));
  }
  class FletSocket extends Native {
    constructor(...args) {
      super(...args);
      if (new URL(this.url).host !== location.host) return;
      this.addEventListener(
        'message',
        (e) => {
          if (typeof e.data !== 'string' || !e.data.startsWith('{"tracecodeInspector":')) return;
          let m;
          try {
            m = JSON.parse(e.data).tracecodeInspector;
          } catch {
            return;
          }
          e.stopImmediatePropagation();
          if (m?.kind === 'ready' && m.protocol === 1) {
            socket = this;
            view = id();
            tell('tracecode.flet-ready');
            return;
          }
          if (socket !== this) return;
          if (m.kind === 'controls' && typeof m.request === 'string') {
            const payload = {
              request: m.request,
              view,
              items: Array.isArray(m.items) ? m.items.slice(0, 512) : [],
              limited: !!m.limited,
            };
            const listener = catalogs.get(m.request);
            if (listener) listener(payload);
            else {
              const layout = globalThis[Symbol.for('tracecode.flet.layout')];
              if (layout?.elementId)
                payload.items = payload.items.map((row) => ({
                  ...row,
                  elementKey: layout.elementId(view, row),
                }));
              tell('tracecode.flet-controls', payload);
            }
          }
          if (m.kind === 'saved') pending.get(m.request)?.(m.ok === true);
        },
        true,
      );
      this.addEventListener('close', () => {
        if (socket === this) {
          socket = null;
          for (const done of catalogs.values()) done(null);
          for (const done of pending.values()) done(false);
          tell('tracecode.flet-disconnected');
        }
      });
    }
    send(data) {
      if (
        this === socket &&
        typeof data === 'string' &&
        data.length <= 2 * 1024 * 1024 &&
        data.slice(0, 160).includes('"pageEventFromWeb"')
      ) {
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {}
        const ev = msg?.payload;
        if (
          msg?.action === 'pageEventFromWeb' &&
          ev &&
          ev.eventTarget !== 'page' &&
          typeof ev.eventTarget === 'string' &&
          ev.eventTarget.length <= 96 &&
          actions.has(ev.eventName)
        ) {
          const request = id(),
            flow = workflow;
          if (flow) {
            if (pending.size >= 256) missing = true;
            else {
              const saved = new Promise((resolve) => {
                const done = (ok) => {
                  clearTimeout(timer);
                  pending.delete(request);
                  if (!ok) missing = true;
                  resolve();
                };
                const timer = setTimeout(() => done(false), 8000);
                pending.set(request, done);
              });
              receipts.add(saved);
              saved.finally(() => receipts.delete(saved));
            }
          }
          send(this, {
            kind: 'mark',
            request,
            target: ev.eventTarget,
            event: ev.eventName,
            workflow: flow,
            view,
            stamp: String(
              BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000)) * 1000n,
            ),
          });
        }
      }
      return super.send(data);
    }
  }
  window.WebSocket = FletSocket;
  window[Symbol.for('tracecode.flet')] = {
    get active() {
      return !!socket;
    },
    controls(all = false) {
      if (!socket) return Promise.resolve(null);
      const request = id();
      return new Promise((resolve) => {
        const done = (r) => {
          clearTimeout(timer);
          catalogs.delete(request);
          resolve(r);
        };
        const timer = setTimeout(() => done(null), 3500);
        catalogs.set(request, done);
        try {
          send(socket, { kind: 'controls', request, all });
        } catch {
          done(null);
        }
      });
    },
    start(w) {
      if (workflow !== w) missing = false;
      workflow = w;
    },
    async stop() {
      workflow = null;
      await Promise.allSettled([...receipts]);
      return !missing;
    },
  };
  window.addEventListener('message', (e) => {
    if (e.source !== parent || e.origin !== management) return;
    const m = e.data;
    if (m?.type === 'tracecode.flet-status' && socket) tell('tracecode.flet-ready');
    if (m?.type === 'tracecode.flet-list' && /^[a-f0-9]{32}$/.test(m.request)) {
      if (socket) send(socket, { kind: 'controls', request: m.request });
      else tell('tracecode.flet-controls', { request: m.request, unavailable: true, items: [] });
    }
  });
})();
