'use strict';
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } = require('electron');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { mkdirSync, existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  workspaceAddress,
  trustedDocument,
  requestHeaders,
  validMessage,
} = require('./host-policy.cjs');

app.enableSandbox();
app.setName('TraceCode');
const base =
  process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : path.isAbsolute(process.env.XDG_DATA_HOME || '')
      ? process.env.XDG_DATA_HOME
      : path.join(os.homedir(), '.local', 'share');
const state = path.resolve(process.env.TRACECODE_DESKTOP_STATE || path.join(base, 'TraceCode'));
const profile = path.join(state, 'WebView');
mkdirSync(profile, { recursive: true, mode: 0o700 });
app.setPath('userData', profile);
let win,
  child,
  address,
  stopping = false,
  mayClose = false,
  picking = false,
  lastFolder,
  failed = false;
function trusted(event) {
  return (
    !stopping &&
    win &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame &&
    trustedDocument(event.senderFrame.url, address)
  );
}
function send(message) {
  if (child && child.exitCode === null && !child.stdin.destroyed)
    child.stdin.write(JSON.stringify(message) + '\n');
}
// A choice finished in the browser session window returns the person to this window.
function bringForward() {
  if (win.isMinimized()) win.restore();
  win.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  win.focus();
  if (!win.isFocused()) {
    win.flashFrame(true);
    win.once('focus', () => win.flashFrame(false));
  }
}
ipcMain.on('tracecode:message', (event, message) => {
  if (!trusted(event) || !validMessage(message)) return;
  if (message.method === 'activate') {
    bringForward();
    win.webContents.send('tracecode:event', { id: message.id, value: true });
  } else if (message.method === 'copyPrompt') {
    const value = message.args.text;
    if (typeof value !== 'string' || value.length > 4096) return;
    try {
      clipboard.writeText(value);
      win.webContents.send('tracecode:event', { id: message.id, value: true });
    } catch {
      win.webContents.send('tracecode:event', {
        id: message.id,
        error: 'Copy the displayed request from the workspace.',
      });
    }
  } else send(message);
});
ipcMain.handle('tracecode:folder', async (event) => {
  if (!trusted(event) || picking) return null;
  picking = true;
  try {
    const result = await dialog.showOpenDialog(win, {
      title: 'Open a project in TraceCode',
      buttonLabel: 'Open project',
      defaultPath: lastFolder,
      properties: ['openDirectory'],
    });
    if (result.canceled || !trusted(event) || !result.filePaths.length) return null;
    lastFolder = result.filePaths[0];
    return lastFolder;
  } finally {
    picking = false;
  }
});
ipcMain.on('tracecode:external', (event, url) => {
  if (trusted(event) && typeof url === 'string' && url.length <= 8192 && /^https?:\/\//i.test(url))
    send({ id: 2147483647, method: 'external', args: { url } });
});
function failure(detail) {
  if (failed || stopping) return;
  failed = true;
  dialog.showErrorBox('TraceCode could not open', detail);
  void shutdown(false);
}
function stopGroup(signal) {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}
async function shutdown(ask = true) {
  if (stopping || mayClose) return;
  stopping = true;
  if (ask && win && !win.isDestroyed() && trustedDocument(win.webContents.getURL(), address)) {
    const dirty = await win.webContents
      .executeJavaScript('Boolean(window.tracecodeDirty)')
      .catch(() => false);
    if (dirty) {
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        message: 'Discard your unsaved source edit and close TraceCode?',
        buttons: ['Keep editing', 'Discard and close'],
        defaultId: 0,
        cancelId: 0,
      });
      if (result.response !== 1) {
        stopping = false;
        return;
      }
    }
  }
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => stopGroup('SIGTERM'), 10000);
      const force = setTimeout(() => {
        stopGroup('SIGKILL');
      }, 13000);
      child.once('exit', () => {
        clearTimeout(timer);
        clearTimeout(force);
        resolve();
      });
      send({ method: 'shutdown' });
      child.stdin.end();
    });
  }
  mayClose = true;
  app.quit();
}
app.on('before-quit', (e) => {
  if (!mayClose) {
    e.preventDefault();
    void shutdown();
  }
});
app.on('window-all-closed', () => void shutdown(false));
function openWindow(origin) {
  const wc = win.webContents,
    ses = wc.session;
  let opening = true;
  ses.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
    const headers = requestHeaders(details, wc.id, origin, wc.mainFrame, opening);
    if (details.resourceType === 'mainFrame' && headers['X-TraceCode-Desktop']) opening = false;
    done({ requestHeaders: headers });
  });
  ses.setPermissionCheckHandler(
    (contents, permission, requestingOrigin) =>
      permission === 'clipboard-sanitized-write' &&
      contents === wc &&
      requestingOrigin === origin.origin,
  );
  ses.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(
      contents === wc &&
        permission === 'clipboard-sanitized-write' &&
        details.isMainFrame === true &&
        trustedDocument(wc.getURL(), origin),
    ),
  );
  ses.setDevicePermissionHandler(() => false);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-redirect', (e) => {
    if (e.isMainFrame) e.preventDefault();
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());
  // Match the Windows host: Ctrl (Command on macOS) with +, - or 0, or with the wheel, zooms Studio.
  const zoomKeys = new Map([
    ['=', 1],
    ['+', 1],
    ['-', -1],
    ['_', -1],
    ['0', 0],
  ]);
  const zoom = (step) => {
    wc.zoomLevel = step ? Math.min(5, Math.max(-3, wc.zoomLevel + step / 2)) : 0;
  };
  wc.on('zoom-changed', (_e, direction) => zoom(direction === 'in' ? 1 : -1));
  wc.on('before-input-event', (e, input) => {
    const command = process.platform === 'darwin' ? input.meta : input.control;
    if (input.type !== 'keyDown' || input.alt || !command || !zoomKeys.has(input.key)) return;
    e.preventDefault();
    zoom(zoomKeys.get(input.key));
  });
  wc.on('render-process-gone', (_e, d) => {
    if (d.reason !== 'clean-exit')
      failure('The workspace window stopped. Reopen TraceCode to continue.');
  });
  void win.loadURL(origin.studio).then(
    () => win.show(),
    () => failure('The local workspace could not be displayed.'),
  );
}
function start() {
  const engine = path.join(process.resourcesPath, 'workbench'),
    node = path.join(process.resourcesPath, 'runtime', 'node');
  if (!existsSync(path.join(engine, 'bin', 'desktop-sidecar.js')) || !existsSync(node)) {
    failure('The desktop runtime is incomplete. Reinstall the full TraceCode package.');
    return;
  }
  win = new BrowserWindow({
    title: 'TraceCode',
    width: 1480,
    height: 960,
    minWidth: 640,
    minHeight: 480,
    show: false,
    backgroundColor: '#f7f7f2',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: false,
      spellcheck: false,
      disableDialogs: false,
    },
  });
  if (process.platform !== 'darwin') win.removeMenu();
  // A ready sidecar may supersede the local splash before its first paint.
  // Startup content has no project privileges and never delays the Studio navigation.
  void win.loadFile(path.join(__dirname, 'startup.html')).then(
    () => {
      if (!address && !stopping && !win.isDestroyed()) win.show();
    },
    () => {
      /* Studio or the existing startup error dialog owns the next screen. */
    },
  );
  win.on('close', (e) => {
    if (!mayClose) {
      e.preventDefault();
      void shutdown();
    }
  });
  const env = { ...process.env, TRACECODE_DESKTOP_STATE: state };
  const dirs = [
    path.dirname(node),
    ...String(env.PATH || '')
      .split(':')
      .filter((d) => path.isAbsolute(d)),
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.volta', 'bin'),
    path.join(os.homedir(), '.docker', 'bin'),
    '/Applications/Docker.app/Contents/Resources/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  env.PATH = [...new Set(dirs)].join(':');
  child = spawn(node, [path.join(engine, 'bin', 'desktop-sidecar.js')], {
    cwd: engine,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  child.stderr.on('data', (data) => process.stderr.write(data));
  const startup = setTimeout(() => failure('The local workspace did not start in time.'), 45000);
  child.on('error', () => {
    clearTimeout(startup);
    failure('The bundled workspace runtime could not start.');
  });
  child.once('exit', () => {
    clearTimeout(startup);
    failure('The local workspace stopped. Reopen TraceCode to continue.');
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (stopping) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      failure('The workspace returned an invalid message.');
      return;
    }
    if (msg.event === 'ready' && !address) {
      address = workspaceAddress(msg);
      if (!address) {
        failure('The workspace returned an invalid address.');
        return;
      }
      clearTimeout(startup);
      openWindow(address);
      return;
    }
    if (!address || win.isDestroyed() || !trustedDocument(win.webContents.getURL(), address)) return;
    if (msg.event === 'external') {
      try {
        const u = new URL(msg.url);
        if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password)
          void shell.openExternal(u.href).catch(() => {});
      } catch {}
    } else if (msg.event !== 'ready') win.webContents.send('tracecode:event', msg);
  });
}
if (!app.requestSingleInstanceLock()) {
  mayClose = true;
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  app
    .whenReady()
    .then(() => {
      if (process.platform === 'darwin')
        Menu.setApplicationMenu(
          Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]),
        );
      start();
    })
    .catch(() => failure('The desktop window could not be initialized.'));
  process.on('SIGTERM', () => void shutdown(false));
}
