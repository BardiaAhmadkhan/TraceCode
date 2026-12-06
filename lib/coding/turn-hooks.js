import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import semver from 'semver';
const exec = promisify(execFile);
// An existing notifier belongs to the user. Query the effective configuration before adding one.
export function availableNotifier(exe, cwd, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(exe, ['app-server', '--listen', 'stdio://'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    let finished = false;
    const timer = setTimeout(() => finish(false), 5000);
    function finish(value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.kill();
      resolve(value);
    }
    const send = (data) => child.stdin.write(JSON.stringify(data) + '\n');
    child.on('error', () => finish(false));
    child.stdin.on('error', () => finish(false));
    child.on('exit', () => finish(false));
    lines.on('line', (line) => {
      if (line.length > 3 * 1024 * 1024) return finish(false);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1 && msg.result) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'config/read', params: { cwd, includeLayers: false } });
      }
      if (msg.id === 2) {
        const c = msg.result?.config;
        finish(
          !!c &&
            typeof c === 'object' &&
            (c.notify == null || (Array.isArray(c.notify) && c.notify.length === 0)),
        );
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'tracecode', version: '1' }, capabilities: {} },
    });
  });
}
export async function turnHookArgs(provider, exe, dir, cwd, env = process.env) {
  try {
    const v = (
      await exec(exe, ['--version'], { cwd, env, timeout: 4500, windowsHide: true })
    ).stdout.match(/\d+\.\d+\.\d+/)?.[0];
    if (!v || !semver.valid(v) || !semver.gte(v, provider === 'codex' ? '0.169.0' : '2.1.326'))
      return [];
    const hook = {
      type: 'mcp_tool',
      server: 'tracecode_selection',
      tool: 'turn_finished',
      input: { summary: '${last_assistant_message}' },
      timeout: 4,
    };
    if (provider === 'codex') {
      if (!(await availableNotifier(exe, cwd, env))) return [];
      const notifier = fileURLToPath(new URL('../../bin/codex-turn.js', import.meta.url));
      return ['-c', 'notify=' + JSON.stringify([process.execPath, notifier, dir])];
    }
    // A session-only plugin leaves the user's other Claude hooks and permissions in place.
    const plugin = path.join(dir, 'review-plugin');
    await mkdir(path.join(plugin, '.claude-plugin'), { recursive: true });
    await mkdir(path.join(plugin, 'hooks'));
    await writeFile(
      path.join(plugin, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'tracecode-review',
        version: '1.0.0',
        description: 'Notify TraceCode when the current request has a reply.',
      }),
    );
    await writeFile(
      path.join(plugin, 'hooks', 'hooks.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }),
    );
    return ['--plugin-dir', plugin];
  } catch {
    return [];
  }
}
