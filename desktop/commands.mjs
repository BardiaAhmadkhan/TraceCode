import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
const root = fileURLToPath(new URL('../', import.meta.url));
const [action, ...args] = process.argv.slice(2);
if (!['start', 'build', 'dist'].includes(action)) throw Error('Use start, build or dist.');
function run(program, argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, argv, { cwd: root, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      code === 0
        ? resolve()
        : reject(Error('Desktop ' + action + ' stopped (' + (signal ?? code) + ').')),
    );
  });
}
if (process.platform === 'win32') {
  if (args.some((arg) => arg.startsWith('--target=')))
    throw Error('Use a macOS or Linux build environment for a POSIX target.');
  if (action === 'dist') await run(process.execPath, ['desktop/package.js', ...args]);
  else
    await run('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'desktop/' + (action === 'start' ? 'Start.ps1' : 'Build.ps1'),
      ...args,
    ]);
} else {
  const { buildDesktop, targetOptions, desktopExecutable } = await import('./package-posix.mjs');
  const options = targetOptions(args);
  if (action === 'start' && (options.platform !== process.platform || options.arch !== process.arch))
    throw Error('Choose the native architecture to launch the desktop.');
  const exe = desktopExecutable(root, pkg.version, options.platform, options.arch);
  if (action !== 'start' || !existsSync(exe)) await buildDesktop(root, options, action === 'dist');
  if (action === 'start') await run(exe, []);
}
