import { publicNpmVersions, checkPublicPackages } from './package-advisories.js';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { childProcess } from './process.js';

export function scanTimeBudget(bytes) {
  const mib = 1024 * 1024;
  if (!Number.isSafeInteger(bytes) || bytes <= 128 * mib) return 300000;
  return Math.min(900000, 300000 + 1000 * Math.ceil((bytes - 128 * mib) / mib));
}
function scanProcess(program, args, signal, budget) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    let timedOut = false;
    const child = childProcess(program, args, { signal }),
      timeout = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, budget);
    child.stdin.end();
    child.stdout.resume();
    child.stderr.resume();
    child.once('error', (e) => {
      clearTimeout(timeout);
      reject(e);
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (timedOut) reject(Object.assign(Error('Scan deadline reached.'), { code: 'SCAN_TIME_LIMIT' }));
      else resolve(code);
    });
  });
}
export async function scanDirectory(
  dir,
  signal,
  { system = process.platform, execute = scanProcess, bytes } = {},
) {
  const windows = system === 'win32';
  const engine = windows ? 'Microsoft Defender' : 'ClamAV';
  const program = windows
    ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe')
    : 'clamscan';
  const args = windows
    ? ['-Scan', '-ScanType', '3', '-File', dir, '-DisableRemediation']
    : [
        '--recursive',
        '--infected',
        '--alert-exceeds-max=yes',
        '--max-filesize=600M',
        '--max-scansize=1600M',
        '--no-summary',
        '--',
        dir,
      ];
  const budget = scanTimeBudget(bytes);
  let result;
  try {
    result = await execute(program, args, signal, budget);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'SCAN_TIME_LIMIT')
      throw Error(
        engine +
          ' reached the scan time limit (' +
          Math.ceil(budget / 60000) +
          ' minutes). The input has no completed scan. Execution is blocked.',
      );
    throw Error(
      engine +
        ' could not start. ' +
        (windows
          ? 'Enable Microsoft Defender Antivirus and update its security intelligence.'
          : 'Install ClamAV and update its signatures with freshclam.') +
        ' Relaunch to scan again.',
    );
  }
  signal?.throwIfAborted();
  if (result !== 0)
    throw Error(
      engine +
        (result === (windows ? 2 : 1)
          ? ' reported a threat or an incomplete scan.'
          : result === null
            ? ' stopped before returning a scan result.'
            : ' could not complete the scan (exit ' + result + ').') +
        ' Execution is blocked. Review the antivirus log and retry after resolving the finding.',
    );
  return engine;
}
export async function scanLaunchInput(session, kind, folder, bytes) {
  const budget = scanTimeBudget(bytes),
    started = performance.now();
  session.phase('scanning', kind, budget + 30000);
  session.security ??= { checks: [] };
  const check = {
    subject: kind,
    status: 'scanning',
    budgetMs: budget,
    ...(Number.isSafeInteger(bytes) && { inputBytes: bytes }),
  };
  session.security.checks.push(check);
  try {
    check.engine = await scanDirectory(folder, session.signal, { bytes });
    check.status = 'passed';
    session.log(check.engine + ' completed the scan of ' + kind + '.');
  } catch (e) {
    check.status = 'blocked';
    throw e;
  } finally {
    check.elapsedMs = Math.round(performance.now() - started);
  }
}
// Copy only a byte stream to a file chosen by TraceCode. Guest-provided archives are never extracted on the host.
export async function quarantineStream(proc, file, limit, signal) {
  let bytes = 0;
  const digest = createHash('sha256');
  const completed = new Promise((res, rej) => {
    proc.once('error', rej);
    proc.once('close', (code) =>
      code === 0 ? res() : rej(Error('Could not export the dependency scan input.')),
    );
  });
  proc.stdin.end();
  proc.stderr.resume();
  const measured = new Transform({
    transform(block, enc, done) {
      bytes += block.length;
      if (bytes > limit) return done(Error('The dependency scan input exceeds its size limit.'));
      digest.update(block);
      done(null, block);
    },
  });
  try {
    await Promise.all([
      completed,
      pipeline(proc.stdout, measured, createWriteStream(file, { flags: 'wx', mode: 0o600 }), {
        signal,
      }),
    ]);
    return { bytes, hash: digest.digest('hex') };
  } finally {
    if (proc.exitCode === null) proc.kill();
  }
}
export async function scanNpmTree(runner, dir) {
  const s = runner.session;
  const present = await runner.execute(['sh', '-c', 'test ! -d node_modules || printf present'], {
    dir,
  });
  if (!present.length) return;
  const lock = await runner.execute(
    [
      'node',
      '-e',
      "const fs=require('node:fs');const f='node_modules/.package-lock.json';process.stdout.write(fs.existsSync(f)?fs.readFileSync(f):'{}')",
    ],
    { dir, maxBytes: 16 * 1024 * 1024 },
  );
  await checkPublicPackages(s, publicNpmVersions(JSON.parse(lock.toString())));
  const folder = await mkdtemp(path.join(runner.snapshot.parent, 'dependency-scan-'));
  try {
    const input = await quarantineStream(
      runner.process(['tar', '-czf', '-', '-C', dir, 'node_modules']),
      path.join(folder, 'packages.tar.gz'),
      900 * 1024 * 1024,
      s.signal,
    );
    await scanLaunchInput(s, 'installed npm dependencies', folder, input.bytes);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

export async function scanBuiltFiles(runner, subject) {
  const s = runner.session,
    folder = await mkdtemp(path.join(runner.snapshot.parent, 'build-scan-'));
  try {
    // The guest selects only existing, fixed sandbox paths. The antivirus scans their archive on the host.
    const command =
      'set -eu; set -- work; for p in tmp/tc-python tmp/tc-tools tmp/cargo tmp/go/pkg/mod tmp/tc-m2 tmp/tc-gradle tmp/tc-build tmp/tc-application tmp/home/.nuget/packages tmp/vendor; do if [ -e "/$p" ]; then set -- "$@" "$p"; fi; done; exec tar -czf - -C / "$@"';
    const input = await quarantineStream(
      runner.process(['sh', '-c', command], '/'),
      path.join(folder, 'artifacts.tar.gz'),
      1200 * 1024 * 1024,
      s.signal,
    );
    await scanLaunchInput(s, subject, folder, input.bytes);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
}
export async function scanImageFilesystem(provider, snapshot, session, name, service) {
  const folder = await mkdtemp(path.join(snapshot.parent, 'image-scan-'));
  try {
    session.phase('scanning', 'export ' + service);
    const proc = childProcess(provider.program, [...provider.prefix, 'export', name]);
    const input = await quarantineStream(
      proc,
      path.join(folder, 'filesystem.tar'),
      2048 * 1024 * 1024,
      session.signal,
    );
    await scanLaunchInput(session, 'container filesystem for ' + service, folder, input.bytes);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
}
