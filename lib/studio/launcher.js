import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { startWorkbench } from '../server.js';

export async function launchStudio(values) {
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Studio port.');
  const base =
    process.env.LOCALAPPDATA ??
    process.env.XDG_DATA_HOME ??
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : path.join(os.homedir(), '.local', 'share'));
  const studioHistory = values.ephemeral
    ? null
    : path.resolve(values['state-dir'] ?? path.join(base, 'TraceCode', 'archives'));
  let app,
    origin = 'http://127.0.0.1:' + port;
  try {
    app = await startWorkbench({
      root: fileURLToPath(new URL('../../', import.meta.url)),
      db: ':memory:',
      port,
      studioHome: true,
      studioHistory,
    });
    origin = app.origin;
  } catch (e) {
    if (e.code !== 'EADDRINUSE' || values['state-dir'] || values.ephemeral) throw e;
    const identity = await fetch(origin + '/studio-api/identity', {
      signal: AbortSignal.timeout(1500),
      redirect: 'error',
    })
      .then((r) => r.json())
      .catch(() => null);
    if (identity?.product !== 'TraceCode' || identity.protocol !== 1)
      throw new Error('Another application is using port ' + port + '. Select a different --port.');
  }
  try {
    if (values.project) {
      const project = path.resolve(values.project);
      if (app) await app.openProject(project);
      else {
        const result = await fetch(origin + '/studio-api/open', {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'x-tracecode-studio': '1' },
          body: JSON.stringify({ path: project }),
        });
        if (!result.ok) throw new Error((await result.json()).error);
      }
    }
  } catch (e) {
    await app?.close();
    throw e;
  }
  const url = origin + '/studio';
  console.log('TraceCode Project Studio  ' + url);
  if (!values['no-open']) {
    const launch =
      process.platform === 'win32'
        ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
        : process.platform === 'darwin'
          ? ['open', url]
          : ['xdg-open', url];
    const child = spawn(launch[0], launch.slice(1), {
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
    });
    child.on('error', () => {});
    child.unref();
  }
  if (app) {
    process.once('SIGINT', () => void app.close());
    process.once('SIGTERM', () => void app.close());
  }
}
