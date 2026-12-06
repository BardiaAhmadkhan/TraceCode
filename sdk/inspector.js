import { enableInspection } from './element.js';

export function mountInspector({ workbench = 'http://127.0.0.1:4319', nonce } = {}) {
  const url = new URL(workbench);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new TypeError('Use a local TraceCode workbench URL.');
  const host = document.createElement('div');
  host.setAttribute('data-tracecode-widget', '');
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  if (nonce) style.nonce = nonce;
  style.textContent = [
    ':host{all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;font:13px/1.4 system-ui;color:#19212b}',
    'section{display:grid;gap:8px;justify-items:end}button,a{font:inherit}button{display:flex;align-items:center;gap:9px;background:#283d9d;color:#fffdf3;padding:9px 13px;border:1px solid #374ca2;border-radius:2px;font-weight:600;cursor:pointer}button:before{content:"";display:block;width:8px;height:8px;border:1px solid #f1db86;transform:rotate(45deg)}button[aria-pressed=true]:before{background:#f1db86}',
    'aside{max-width:min(335px,calc(100vw - 42px));background:#faf9f3;border:1px solid #bcc2ba;border-left:3px solid #2846ae;border-radius:2px;padding:12px 14px;box-shadow:0 3px 15px #172a2022;overflow-wrap:anywhere}',
    'strong,code,a{display:block}code{margin:5px 0;font:12px/1.45 monospace}a{color:#273da4;text-underline-offset:3px}button:focus-visible,a:focus-visible{outline:3px solid #167e8b;outline-offset:2px}[hidden]{display:none!important}',
  ].join('\n');
  const section = document.createElement('section'),
    result = document.createElement('aside'),
    toggle = document.createElement('button');
  result.hidden = true;
  result.setAttribute('role', 'status');
  toggle.type = 'button';
  toggle.textContent = 'TraceCode · Inspect';
  toggle.setAttribute('aria-pressed', 'false');
  section.append(result, toggle);
  shadow.append(style, section);
  (document.body ?? document.documentElement).append(host);
  let stop;
  function reset() {
    stop?.();
    stop = undefined;
    toggle.setAttribute('aria-pressed', 'false');
    toggle.textContent = 'TraceCode · Inspect';
  }
  function cancel() {
    reset();
    result.hidden = true;
  }
  function onKey(event) {
    if (event.key === 'Escape') {
      cancel();
      toggle.focus();
    }
  }
  toggle.onclick = () => {
    if (stop) {
      cancel();
      return;
    }
    toggle.setAttribute('aria-pressed', 'true');
    toggle.textContent = 'Cancel inspection';
    result.hidden = false;
    result.textContent = 'Select an element to inspect its source.';
    stop = enableInspection((info) => {
      reset();
      result.replaceChildren();
      const title = document.createElement('strong');
      title.textContent = info?.source?.symbol ?? info?.feature ?? 'No source annotation';
      result.append(title);
      if (info?.source) {
        const code = document.createElement('code');
        code.textContent = info.source.file + (info.source.line ? ':' + info.source.line : '');
        result.append(code);
      }
      if (info?.feature) {
        const link = document.createElement('a'),
          destination = new URL('/', url);
        destination.hash = new URLSearchParams({ feature: info.feature }).toString();
        link.href = destination.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Open observed executions';
        result.append(link);
      }
      toggle.focus();
    });
  };
  const keyHandler = (e) => {
    if (stop || !result.hidden) onKey(e);
  };
  document.addEventListener('keydown', keyHandler);
  return () => {
    reset();
    document.removeEventListener('keydown', keyHandler);
    host.remove();
  };
}
