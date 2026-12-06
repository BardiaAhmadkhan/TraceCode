'use strict';
const { contextBridge, ipcRenderer } = require('electron');

if (
  process.isMainFrame &&
  location.protocol === 'http:' &&
  location.hostname === '127.0.0.1' &&
  location.pathname === '/studio'
) {
  contextBridge.exposeInMainWorld('tracecodeDesktop', {
    postMessage: (message) => ipcRenderer.send('tracecode:message', message),
    addEventListener(type, listener) {
      if (type === 'message' && typeof listener === 'function')
        ipcRenderer.on('tracecode:event', (_event, data) => listener({ data }));
    },
    chooseFolder: () => ipcRenderer.invoke('tracecode:folder'),
  });
  const external = (event) => {
    if (!event.isTrusted || event.defaultPrevented) return;
    const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (link?.target !== '_blank' || link.hasAttribute('download')) return;
    event.preventDefault();
    ipcRenderer.send('tracecode:external', link.href);
  };
  addEventListener('click', external, true);
  addEventListener(
    'auxclick',
    (event) => {
      if (event.button === 1) external(event);
    },
    true,
  );
}
