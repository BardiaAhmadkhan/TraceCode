import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../../package.json' with { type: 'json' };
const root = fileURLToPath(new URL('../../', import.meta.url));
const out = path.join(root, 'output', 'package');
const args = process.argv.slice(2);
if (process.platform === 'win32') {
  if (args.some((a) => a !== '--release'))
    throw Error('Windows Setup targets x64. Use --release for publisher signing.');
  const identity = process.env.TRACECODE_WINDOWS_SIGN_THUMBPRINT;
  if (args.includes('--release') && !identity)
    throw Error('A Windows publisher signing identity is required.');
  const zip = path.join(out, 'TraceCode-' + pkg.version + '-windows-x64.zip');
  const stage = await mkdtemp(path.join(os.tmpdir(), 'tracecode-installer-payload-'));
  try {
    if (!existsSync(zip))
      execFileSync(process.execPath, [path.join(root, 'desktop/package.js')], {
        cwd: root,
        stdio: 'inherit',
      });
    execFileSync('tar.exe', ['-xf', zip, '-C', stage], { stdio: 'inherit' });
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'RemoteSigned',
        '-File',
        path.join(root, 'desktop/installer/Build-Windows.ps1'),
        '-Payload',
        stage,
        '-Destination',
        out,
        ...(args.includes('--release') ? ['-SigningThumbprint', identity] : []),
      ],
      { stdio: 'inherit' },
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
} else {
  const { targetOptions, buildDesktop } = await import('../package-posix.mjs');
  await buildDesktop(root, { ...targetOptions(args), installer: true }, true);
}
