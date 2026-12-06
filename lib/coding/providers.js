import os from 'node:os';
import path from 'node:path';
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { callCapabilities, settingsArgs } from './call-settings.js';
const exec = promisify(execFile);
const mcp = fileURLToPath(new URL('../../bin/selection-mcp.js', import.meta.url));
export const providers = {
  codex: { label: 'Codex', site: 'https://developers.openai.com/codex/cli/' },
  claude: { label: 'Claude Code', site: 'https://code.claude.com/docs/en/quickstart' },
};

export function findClient(id, exclude) {
  if (!Object.hasOwn(providers, id)) throw new Error('Choose Codex or Claude Code.');
  const win = process.platform === 'win32',
    exe = id + (win ? '.exe' : ''),
    home = os.homedir(),
    candidates = [];
  const dirs = [
    path.join(home, '.local', 'bin'),
    ...String(process.env.PATH ?? '')
      .split(path.delimiter)
      .filter(
        (d) =>
          d &&
          path.isAbsolute(d) &&
          !(win && /[\\/]\.(?:vscode(?:-insiders)?|cursor)[\\/]extensions[\\/]/i.test(d)),
      ),
  ];
  if (!win)
    dirs.push(
      path.join(home, '.volta', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.nvm', 'current', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
    );
  for (const d of new Set(dirs)) candidates.push(path.join(d, exe));
  if (win) {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const npm = path.join(process.env.APPDATA ?? home, 'npm', 'node_modules');
    if (id === 'codex') {
      const base = path.join(npm, '@openai', 'codex');
      for (const prefix of [
        path.join(base, 'node_modules', '@openai', 'codex-win32-' + process.arch),
        base,
      ]) {
        for (const sub of ['bin', 'codex'])
          candidates.push(path.join(prefix, 'vendor', arch + '-pc-windows-msvc', sub, exe));
      }
    } else {
      const base = path.join(npm, '@anthropic-ai', 'claude-code');
      candidates.push(
        path.join(base, 'bin', exe),
        path.join(base, 'node_modules', '@anthropic-ai', 'claude-code-win32-' + process.arch, exe),
      );
    }
    for (const editor of ['.vscode', '.vscode-insiders', '.cursor']) {
      const ext = path.join(home, editor, 'extensions');
      if (!existsSync(ext)) continue;
      const pattern =
        id === 'codex'
          ? /^openai\.chatgpt-[\d.]+-win32-(?:x64|arm64)$/
          : /^anthropic\.claude-code-[\d.]+-win32-(?:x64|arm64)$/;
      let installed;
      try {
        installed = readdirSync(ext);
      } catch {
        continue;
      }
      const names = installed
        .filter((n) => pattern.test(n))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const n of names)
        candidates.push(
          id === 'codex'
            ? path.join(ext, n, 'bin', 'windows-' + arch, exe)
            : path.join(ext, n, 'resources', 'native-binary', exe),
        );
    }
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        const file = realpathSync.native(candidate);
        if (!win) accessSync(file, constants.X_OK);
        if (exclude) {
          const rel = path.relative(exclude, file);
          if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) continue;
        }
        return file;
      }
    } catch {}
  }
}
export async function clientInfo(id, refresh = false) {
  const file = findClient(id);
  if (!file) return { id, ...providers[id], available: false };
  try {
    const { stdout } = await exec(file, ['--version'], {
      cwd: os.tmpdir(),
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 8192,
    });
    return {
      id,
      ...providers[id],
      available: true,
      signedIn: await accountStatus(file, id),
      capabilities: await callCapabilities(id, file, refresh),
      version: stdout.match(/\d+\.\d+\.\d+(?:[-.][\w.]+)?/)?.[0] ?? 'installed',
    };
  } catch {
    return { id, ...providers[id], available: false, issue: 'The installed client did not start.' };
  }
}
async function accountStatus(file, id) {
  const args = id === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'];
  const result = await exec(file, args, {
    cwd: os.tmpdir(),
    windowsHide: true,
    timeout: 5500,
    maxBuffer: 16384,
  }).catch((e) => e);
  if (id === 'claude') {
    try {
      const status = JSON.parse(result.stdout);
      return typeof status.loggedIn === 'boolean' ? status.loggedIn : null;
    } catch {
      return null;
    }
  }
  const message = String(result.stdout ?? '') + ' ' + String(result.stderr ?? '');
  if (/not logged in|not signed in/i.test(message)) return false;
  return /logged in|signed in/i.test(message) ? true : null;
}
export function handoff(revision) {
  return (
    'Use the tracecode_selection MCP tool get_selection with revision "' +
    revision +
    '" now. Alternatively read MCP resource tracecode://selection/' +
    revision +
    ' from server tracecode_selection. It contains my task and the exact source evidence I selected in TraceCode. Use list_selection_ranges and read_selection_source if you need more of those files. If the evidence cannot be retrieved, tell me before proceeding.'
  );
}
export function clientArgs(
  id,
  mode,
  dir,
  revision,
  settings = { mode: 'default', model: '', effort: '' },
  manual,
  delivery = 'mcp',
) {
  if (!Object.hasOwn(providers, id)) throw new Error('Unsupported assistant.');
  if (mode === 'login') return id === 'codex' ? ['login'] : ['auth', 'login'];
  const args = [mcp, dir],
    initial = handoff(revision);
  if (id === 'claude')
    return [
      ...settingsArgs(id, settings, manual),
      '--mcp-config',
      JSON.stringify({ mcpServers: { tracecode_selection: { command: process.execPath, args } } }),
      ...(delivery === 'paste' ? [] : ['--', initial]),
    ];
  return [
    ...settingsArgs(id, settings, manual),
    '-c',
    'mcp_servers.tracecode_selection.command=' + JSON.stringify(process.execPath),
    '-c',
    'mcp_servers.tracecode_selection.args=' + JSON.stringify(args),
    '-c',
    'mcp_servers.tracecode_selection.required=true',
    ...(settings.mode === 'plan' || delivery === 'paste' ? [] : ['--', initial]),
  ];
}
