import { lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { command } from './process.js';

// Use an installed Git binary. Neither a project executable nor an inherited Git
// configuration/environment variable is used as a command.
function systemGit() {
  const candidates =
    process.platform === 'win32'
      ? [
          process.env.ProgramW6432,
          process.env.ProgramFiles,
          process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
        ]
          .filter((p) => p && path.isAbsolute(p))
          .map((p) => path.join(p, 'Git', 'cmd', 'git.exe'))
      : process.platform === 'darwin'
        ? [
            '/Library/Developer/CommandLineTools/usr/bin/git',
            '/opt/homebrew/bin/git',
            '/usr/local/bin/git',
            '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
          ]
        : ['/usr/bin/git', '/bin/git', '/usr/local/bin/git'];
  return candidates.find(existsSync);
}

export async function ignoredProjectDirectories(root, signal) {
  const marker = await lstat(path.join(root, '.git')).catch(() => null);
  if (!marker?.isDirectory() || marker.isSymbolicLink()) return null;
  const program = systemGit();
  if (!program) return null;
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const env = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: empty,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    LC_ALL: 'C',
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  async function git(args, input) {
    const r = await command(
      program,
      [
        '--no-pager',
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        '-c',
        'core.hooksPath=' + empty,
        '-c',
        'core.excludesFile=' + empty,
        '-C',
        root,
        ...args,
      ],
      {
        cwd: path.dirname(program),
        env,
        signal,
        timeout: 6000,
        maxBytes: 8 * 1024 * 1024,
        collectStatus: true,
        input,
      },
    );
    if (r.exitCode !== 0 && !(args[0] === 'check-ignore' && r.exitCode === 1))
      throw Error('Git inventory unavailable.');
    return new TextDecoder('utf-8', { fatal: true }).decode(r.stdout).split('\0').filter(Boolean);
  }
  try {
    // A collapsed directory may contain individual ignored files without being
    // ignored itself. Verify the directory rule and independently protect tracked descendants.
    const other = await git([
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--directory',
      '--exclude-standard',
    ]);
    const directories = other.filter(
      (n) => n.endsWith('/') && !n.startsWith('/') && !n.includes('\\') && !n.split('/').includes('..'),
    );
    if (!directories.length) return new Set();
    const ignored = await git(
      ['check-ignore', '--no-index', '--stdin', '-z'],
      Buffer.from(directories.join('\0') + '\0'),
    );
    const scope = new Set(ignored.map((n) => n.replace(/\/$/, '')));
    for (const file of await git(['ls-files', '--cached', '-z'])) {
      for (let at = file.lastIndexOf('/'); at >= 0; at = file.lastIndexOf('/', at - 1)) {
        scope.delete(file.slice(0, at));
        if (!at) break;
      }
    }
    return scope;
  } catch {
    signal?.throwIfAborted();
    // A checkout can still be used without Git. Conservative traversal retains files.
    return null;
  }
}
