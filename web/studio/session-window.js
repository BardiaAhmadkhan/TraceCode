import { toProject, fromProject, sessionActions, sessionMessageBytes } from './protocol.js';
import { pageNavigator } from './pages.js';
import { pageAddress, localPageInput } from './page-address.js';

const role = location.pathname === '/dock' ? 'dock' : 'window',
  dock = role === 'dock';
const client = crypto.randomUUID(),
  notice = document.querySelector('#notice'),
  main = document.querySelector('main'),
  nav = document.querySelector('nav');
let key = location.hash.slice(1);
try {
  if (key) sessionStorage.setItem('tracecode.session.' + role, key);
  else key = sessionStorage.getItem('tracecode.session.' + role);
} catch {}
if (location.hash) history.replaceState(null, '', location.pathname);
let peerOnline = false,
  active = true,
  management,
  origin,
  frame,
  pages,
  configuration,
  queue = [],
  queuedBytes = 0,
  sending = false,
  sequence = 0,
  cursor = 0,
  buttons = new Map(),
  catalog;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function fail(message) {
  active = false;
  notice.textContent = message;
  nav.replaceChildren();
  frame?.remove();
  pages?.dispose();
}
async function rpc(payload, keepalive = false) {
  const r = await fetch('/channel', {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    keepalive,
    headers: {
      'content-type': 'application/json',
      'x-tracecode-role': role,
      'x-tracecode-channel': key,
    },
    body: JSON.stringify({ client, ...payload }),
  });
  if (!r.ok) {
    const m = await r.json().catch(() => ({}));
    const error = Error(m.error || 'The project session is unavailable.');
    error.permanent = [400, 403, 409, 410].includes(r.status);
    throw error;
  }
  return r.json();
}
function tell(message) {
  if (!active) return;
  let size = sessionMessageBytes(message);
  if (size === null || queuedBytes + size > 2 * 1024 * 1024 || queue.length >= 800) {
    if (queue.some((x) => x.message.type === 'tracecode.session-gap')) return;
    message = { type: 'tracecode.session-gap' };
    size = 100;
    if (dock) parentSend(message);
  }
  queuedBytes += size;
  queue.push({ message, size });
  if (!sending) void flush();
}
async function flush() {
  sending = true;
  await pause(8);
  try {
    while (active && queue.length) {
      let bytes = 0,
        n = 0;
      while (n < queue.length && n < 72 && bytes + queue[n].size < 238000) {
        bytes += queue[n++].size;
      }
      const messages = queue.slice(0, n).map((x) => x.message),
        batch = { action: 'send', sequence: ++sequence, messages };
      for (let i = 0; ; i++) {
        try {
          await rpc(batch);
          break;
        } catch (e) {
          if (!active) return;
          if (e.permanent || i >= 4) throw e;
          await pause(200 * (i + 1));
        }
      }
      queue.splice(0, n);
      queuedBytes -= bytes;
    }
  } catch (e) {
    fail(e.message);
  } finally {
    sending = false;
  }
}
function parentSend(m) {
  if (dock && management) parent.postMessage(m, management);
}
function appSend(m) {
  frame?.contentWindow?.postMessage(m, origin);
}
function showTools(items) {
  const present = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!sessionActions.includes(item.id) || typeof item.label !== 'string') continue;
    present.add(item.id);
    let b = buttons.get(item.id);
    if (!b) {
      b = document.createElement('button');
      b.type = 'button';
      b.onclick = () => {
        if (peerOnline) {
          b.disabled = true;
          tell({ type: 'tracecode.session-action', action: item.id });
        }
      };
      buttons.set(item.id, b);
    }
    b.textContent = item.label.slice(0, 65);
    b.disabled = !!item.disabled;
    b.className = item.primary ? 'primary' : '';
    nav.append(b);
  }
  for (const [id, b] of buttons)
    if (!present.has(id)) {
      b.remove();
      buttons.delete(id);
    }
}
function configure(m) {
  const first = !configuration;
  configuration = m;
  if (first && !dock) {
    document.querySelector('#bar').hidden = false;
    pages = pageNavigator({
      send: appSend,
      guide: async () => (await rpc({ action: 'guide' })).available,
      openGuide: () => tell({ type: 'tracecode.session-guide' }),
      navigate: (route, extra) => navigate(route, extra),
      homePath: m.home || '/',
      onSource: (_file, _line, path) => tell({ type: 'tracecode.session-source', path }),
      declared: () =>
        (catalog ??= rpc({ action: 'pages' }).catch((e) => {
          catalog = null;
          throw e;
        })),
    });
    nav.prepend(pages.trigger);
    frame = document.createElement('iframe');
    frame.title = 'Running project';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-pointer-lock');
    frame.setAttribute('allow', 'cross-origin-isolated; fullscreen; gamepad');
    frame.addEventListener('load', () => {
      tell({ type: 'tracecode.session-load' });
      appSend({ type: 'tracecode.page-status' });
    });
    const path = pageAddress(m.path) || '/';
    frame.src = origin + path;
    main.append(frame);
    notice.textContent = '';
  }
  if (!dock) showTools(m.tools);
}
let currentDocument;
function navigate(route, extra = {}) {
  if (!localPageInput(route) || !frame) return;
  if (extra.key && currentDocument) {
    appSend({ type: 'tracecode.page-open', route, ...extra });
    return;
  }
  frame.src = origin + route;
}
function receive(m) {
  if (m.type === 'tracecode.session-connected') {
    peerOnline = true;
    if (dock) {
      notice.textContent = 'Use the session window to navigate, choose items or record a workflow.';
      parentSend({ type: 'tracecode.session-connected' });
    }
    return;
  }
  if (m.type === 'tracecode.session-left') {
    peerOnline = false;
    if (!dock) showTools([]);
    if (dock) {
      notice.textContent = 'Reopen the session window from Pages, or return to the embedded preview.';
      parentSend(m);
    } else {
      notice.textContent =
        'Return to the Application view in TraceCode to reconnect the project tools.';
    }
    return;
  }
  if (m.type === 'tracecode.session-gap') {
    if (dock) parentSend(m);
    else
      notice.textContent = 'Some activity could not be delivered. Check your recording in TraceCode.';
    return;
  }
  if (dock) {
    parentSend(m);
    return;
  }
  if (m.type === 'tracecode.session-config') {
    configure(m);
    return;
  }
  if (m.type === 'tracecode.session-tools') {
    showTools(m.tools);
    if (buttons.size && notice.querySelector('.sent')) notice.textContent = '';
    return;
  }
  if (m.type === 'tracecode.session-handoff') {
    // TraceCode has taken the finished choice and come to the front on its Coding desk.
    const sent = document.createElement('strong');
    sent.className = 'sent';
    sent.textContent = 'Sent to your request in TraceCode.';
    notice.replaceChildren(sent, ' To choose more here, open Application in TraceCode.');
    return;
  }
  if (m.type === 'tracecode.page-open') {
    navigate(m.route, m);
    return;
  }
  if (toProject.has(m.type)) appSend(m);
}
addEventListener('message', (e) => {
  const m = e.data;
  if (!m || typeof m.type !== 'string') return;
  if (dock) {
    if (
      e.source === parent &&
      e.origin === management &&
      (toProject.has(m.type) ||
        ['tracecode.session-tools', 'tracecode.session-config', 'tracecode.session-handoff'].includes(
          m.type,
        ))
    )
      tell(m);
  } else if (e.source === frame?.contentWindow && e.origin === origin && fromProject.has(m.type)) {
    // Only this window's own toolbar can issue session actions. An application
    // frame can supply the same instrumentation evidence as the inline preview.
    if (m.type === 'tracecode.page-location') currentDocument = m.documentId;
    if (m.type === 'tracecode.page-external')
      notice.textContent =
        'This step needs an external service. Use the project’s development provider or inspect its page source in TraceCode.';
    // A sent confirmation explains the missing tools until TraceCode offers them again.
    if (m.type === 'tracecode.page-location' && !notice.querySelector('.sent')) notice.textContent = '';
    pages?.receive(m);
    if (peerOnline) tell(m);
  }
});
async function start() {
  if (!/^[a-f0-9]{48}$/.test(key || '') || (dock ? window === parent : window !== parent))
    throw Error('Open this session from the Pages menu in TraceCode.');
  const identity = await rpc({ action: 'join' });
  management = identity.management;
  origin = identity.app;
  peerOnline = identity.peer;
  if (dock) {
    document.body.className = 'dock';
    const img = document.createElement('img');
    img.src = '/mark.svg';
    img.alt = '';
    const h = document.createElement('h1');
    h.textContent = 'Project session window';
    main.prepend(img, h);
    notice.textContent = identity.peer
      ? 'Connected to your project window.'
      : 'Waiting for the session window to open…';
    parentSend({ type: 'tracecode.session-connected' });
  }
  let failures = 0;
  while (active) {
    try {
      const r = await rpc({ action: 'read', after: cursor });
      for (const m of r.messages || []) receive(m);
      cursor = r.after;
      failures = 0;
    } catch (e) {
      if (!active) return;
      if (e.permanent || ++failures >= 4) throw e;
      notice.textContent = 'Reconnecting to TraceCode…';
      await pause(300 * failures);
    }
  }
}
addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
addEventListener('pagehide', () => {
  active = false;
  void rpc({ action: 'leave' }, true).catch(() => {});
});
void start().catch((e) => fail(e.message || 'Reopen the project session from TraceCode.'));
