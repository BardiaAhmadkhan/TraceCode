import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nativePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectEngine } from '../studio/engine.js';
import { scanDirectory } from '../studio/launch-scan.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../bin/tracecode.js', import.meta.url));
const brewPackage = 'https://github.com/Homebrew/brew/releases/download/7.0.19/Homebrew.pkg';
const brewDigest = 'd53ad2c9b14c3731d25c92c743062c4f336a542a203d2c6f41559e5ddc5cd3b4';
async function execute(file, args, signal, timeout = 900000, env = process.env) {
  return (
    await exec(file, args, { signal, timeout, env, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  ).stdout;
}

export function createSetupPlatform({
  system = process.platform,
  run = execute,
  exists = existsSync,
  engine = detectEngine,
} = {}) {
  const path = system === 'win32' ? nativePath.win32 : nativePath.posix;
  const windows = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const powershell = path.join(windows, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const brew = () => ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find(exists);
  const rootlessPackages = ['podman', 'uidmap', 'slirp4netns', 'fuse-overlayfs'];

  async function works(file, args, signal) {
    try {
      await run(file, args, signal, 12000);
      return true;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }
  async function probe(id, signal) {
    if (id === 'sandbox') {
      await engine({ fastProbe: true, signal });
    } else if (id === 'scanner') {
      const folder = await mkdtemp(path.join(tmpdir(), 'tracecode-setup-check-'));
      try {
        await writeFile(path.join(folder, 'readiness.txt'), 'TraceCode installation check\n');
        await scanDirectory(folder, AbortSignal.any([signal, AbortSignal.timeout(45000)]));
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    } else if (id === 'media' && system === 'win32') {
      await run(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; Add-Type -AssemblyName PresentationCore; $null=[Windows.Media.Imaging.PngBitmapEncoder]::new(); $null=[Windows.Media.Transcoding.MediaTranscoder,Windows.Media.Transcoding,ContentType=WindowsRuntime]::new()",
        ],
        signal,
        20000,
      );
    } else if (id === 'media') {
      await run('ffmpeg', ['-version'], signal, 12000);
    }
  }

  function issue(message) {
    return new Error(message);
  }

  async function installWindows(missing, update, signal) {
    if (missing.includes('scanner')) {
      update('scanner', 'Updating Microsoft Defender’s protection files…');
      const scanner = path.join(
        process.env.ProgramFiles || 'C:\\Program Files',
        'Windows Defender',
        'MpCmdRun.exe',
      );
      try {
        await run(scanner, ['-SignatureUpdate'], signal, 300000);
      } catch {
        signal.throwIfAborted();
        update(
          'scanner',
          'Open Windows Security to check that Microsoft Defender Antivirus is active, then choose Check again.',
        );
      }
    }
    if (missing.includes('media')) {
      update('media', 'Checking the Windows Media Feature Pack…');
      // Windows N/KN exposes the missing platform media runtime as this exact capability.
      const tool = path.join(windows, 'Dism.exe');
      const elevate =
        "$ErrorActionPreference='Stop'; $p=Start-Process -FilePath (Join-Path ([Environment]::SystemDirectory) 'dism.exe') -ArgumentList '/Online','/Add-Capability','/CapabilityName:Media.MediaFeaturePack~~~~0.0.1.0','/NoRestart' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; Write-Output $p.ExitCode";
      const edition = await run(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "(Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion').EditionID",
        ],
        signal,
        10000,
      );
      if (!/N$/i.test(edition.trim()))
        throw issue(
          'Windows could not load its media components. Check Optional Features in Windows Settings, then choose Check again.',
        );
      if (exists(tool)) {
        const code = Number(
          (
            await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', elevate], signal)
          ).trim(),
        );
        if (code === 3010)
          throw issue('Restart Windows to finish installing media support, then reopen TraceCode.');
        if (code !== 0)
          throw issue(
            'Windows could not enable media support. Check Media Feature Pack in Windows Optional Features and try again.',
          );
      }
    }
    if (!missing.includes('sandbox')) return;
    update('sandbox', 'Checking Windows Subsystem for Linux…');
    const wsl = path.join(windows, 'wsl.exe');
    if (!(await works(wsl, ['--status'], signal))) {
      update('sandbox', 'Windows may ask permission to enable its Linux runtime.');
      // Only fixed OS paths and arguments are elevated. The desktop always runs as the signed-in user.
      const result = await run(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; $p=Start-Process -FilePath (Join-Path ([Environment]::SystemDirectory) 'wsl.exe') -ArgumentList '--install','--no-distribution' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; Write-Output $p.ExitCode",
        ],
        signal,
      );
      const code = Number(result.trim());
      if (![0, 3010, 1641].includes(code))
        throw issue(
          'Windows could not enable its Linux runtime. Check virtualization in Windows and try again.',
        );
      if (code !== 0 || !(await works(wsl, ['--status'], signal)))
        throw issue(
          'Restart Windows, reopen TraceCode, then continue setup. Your installed files are ready.',
        );
    }
    update('sandbox', 'Preparing the private project runner…');
    await run(process.execPath, [cli, 'setup-engine'], signal);
  }

  async function installLinux(missing, update, signal) {
    if (!exists('/usr/bin/apt-get') || !exists('/usr/bin/pkexec'))
      throw issue(
        'Open the TraceCode Debian package in your system software installer, including its authorization service, then check again.',
      );
    const requested = new Set();
    if (missing.includes('sandbox')) {
      for (const name of rootlessPackages) requested.add(name);
      if (!exists('/usr/bin/docker') && !exists('/usr/local/bin/docker')) {
        let client = '';
        try {
          client = await run('/usr/bin/apt-cache', ['show', 'docker-cli'], signal, 12000);
        } catch {}
        requested.add(/^Package: docker-cli$/m.test(client) ? 'docker-cli' : 'docker.io');
      }
    }
    if (missing.includes('scanner')) {
      requested.add('clamav');
      requested.add('clamav-freshclam');
    }
    if (missing.includes('media')) requested.add('ffmpeg');
    if (requested.size) {
      const packages = [...requested];
      const installed = await Promise.all(
        packages.map(async (name) => {
          try {
            return (
              (await run('/usr/bin/dpkg-query', ['-W', '-f=${Status}', name], signal, 10000)).trim() ===
              'install ok installed'
            );
          } catch {
            signal.throwIfAborted();
            return false;
          }
        }),
      );
      const needed = packages.filter((name, i) => !installed[i]);
      if (needed.length) {
        update(
          missing[0],
          'Your system software installer will request permission for the missing packages.',
        );
        const installArgs = ['/usr/bin/apt-get', '-y', '--no-remove', 'install', ...needed];
        try {
          await run('/usr/bin/pkexec', installArgs, signal);
        } catch (error) {
          // A refused authorization is final for this attempt. Refresh only stale package metadata.
          signal.throwIfAborted();
          if (
            error.code !== 100 ||
            !/unable to locate package|has no installation candidate|404\s+not found|failed to fetch/i.test(
              error.stderr || '',
            )
          )
            throw error;
          update(missing[0], 'Refreshing the distribution’s software catalog…');
          await run('/usr/bin/pkexec', ['/usr/bin/apt-get', 'update'], signal);
          await run('/usr/bin/pkexec', installArgs, signal);
        }
      }
    }
    if (missing.includes('scanner')) {
      update('scanner', 'Preparing the ClamAV protection files…');
      if (
        !(await works(
          '/usr/bin/systemctl',
          ['is-active', '--quiet', 'clamav-freshclam.service'],
          signal,
        ))
      )
        await run('/usr/bin/pkexec', ['/usr/bin/freshclam', '--stdout'], signal).catch(() =>
          signal.throwIfAborted(),
        );
    }
    if (missing.includes('sandbox')) {
      update('sandbox', 'Starting the project runner for your account…');
      await run('/usr/bin/systemctl', ['--user', 'enable', '--now', 'podman.socket'], signal);
    }
  }

  async function installMac(missing, update, signal, state) {
    if (missing.includes('sandbox') && exists('/Applications/Docker.app')) {
      update('sandbox', 'Opening the installed Docker Desktop…');
      await run('/usr/bin/open', ['-g', '-a', '/Applications/Docker.app'], signal);
      for (let i = 0; i < 12; i++) {
        try {
          await probe('sandbox', signal);
          missing = missing.filter((id) => id !== 'sandbox');
          break;
        } catch {
          signal.throwIfAborted();
        }
        await sleep(2500, undefined, { signal });
      }
      if (missing.includes('sandbox'))
        throw issue('Finish starting Docker Desktop, then choose Check again.');
    }
    if (!missing.length) return;
    if (!(await works('/usr/bin/xcode-select', ['-p'], signal))) {
      await run('/usr/bin/xcode-select', ['--install'], signal, 15000).catch(() =>
        signal.throwIfAborted(),
      );
      throw issue(
        'Finish Apple’s Command Line Tools installation in the system window, then choose Continue setup.',
      );
    }
    if (!brew()) {
      update(missing[0], 'Opening the verified Homebrew installer for the required Mac tools…');
      const stage = await mkdtemp(path.join(tmpdir(), 'tracecode-homebrew-'));
      try {
        const pkg = path.join(stage, 'Homebrew.pkg');
        await run(
          '/usr/bin/curl',
          [
            '--fail',
            '--location',
            '--silent',
            '--show-error',
            '--proto',
            '=https',
            '--proto-redir',
            '=https',
            '--output',
            pkg,
            brewPackage,
          ],
          signal,
        );
        const sum = await run('/usr/bin/shasum', ['-a', '256', pkg], signal, 60000);
        if (sum.split(/\s/)[0] !== brewDigest)
          throw issue('The Homebrew download could not be verified. Retry setup.');
        await run('/usr/sbin/spctl', ['--assess', '--type', 'install', pkg], signal);
        await run('/usr/bin/open', ['-W', '-a', 'Installer', pkg], signal, 1800000);
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
      if (!brew()) throw issue('Homebrew setup was closed. Continue setup when you are ready.');
    }
    const manager = brew();
    const prefix = path.dirname(path.dirname(manager));
    const env = {
      ...process.env,
      PATH: [path.join(prefix, 'bin'), path.join(prefix, 'sbin'), process.env.PATH].join(':'),
    };
    const formulas = missing.flatMap((id) =>
      id === 'sandbox' ? ['colima', 'docker'] : id === 'scanner' ? ['clamav'] : ['ffmpeg'],
    );
    update(missing[0], 'Installing the missing Mac tools with Homebrew…');
    await run(manager, ['install', ...formulas], signal, 1800000, env);
    if (missing.includes('scanner')) {
      update('scanner', 'Downloading the ClamAV protection files…');
      await mkdir(state, { recursive: true, mode: 0o700 });
      const dir = await mkdtemp(path.join(state, '.scan-setup-'));
      try {
        const file = path.join(dir, 'freshclam.conf');
        await writeFile(file, 'DatabaseMirror database.clamav.net\n', { mode: 0o600 });
        await mkdir(path.join(prefix, 'var/lib/clamav'), { recursive: true });
        await run(
          path.join(prefix, 'bin/freshclam'),
          ['--config-file=' + file, '--datadir=' + path.join(prefix, 'var/lib/clamav'), '--stdout'],
          signal,
          900000,
          env,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    if (missing.includes('sandbox')) {
      update('sandbox', 'Starting the local project sandbox…');
      await run(
        path.join(prefix, 'bin/colima'),
        ['start', '--runtime', 'docker'],
        signal,
        1200000,
        env,
      );
    }
  }
  async function provision(ids, update, signal, state) {
    if (!ids.length) return;
    if (system === 'win32') return installWindows(ids, update, signal);
    if (system === 'darwin') return installMac(ids, update, signal, state);
    if (system === 'linux') return installLinux(ids, update, signal);
    throw issue('This operating system does not have a TraceCode desktop installer.');
  }
  return { probe, provision };
}
export const { probe, provision } = createSetupPlatform();
