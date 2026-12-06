import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

export const distro = 'TraceCode-Engine';
const release = 'alpine-minirootfs-3.23.8-x86_64.tar.gz';
const checksum = '56e2810205c17a5dff78cdd7b2c2af4ccdef16f18d765d5bb0f527438b136676';
const marker = 'tracecode-oci-engine-v1';
const wsl = (...args) =>
  execFileSync(
    'wsl.exe',
    ['--distribution', distro, '--cd', '/', '--user', 'root', '--exec', ...args],
    { windowsHide: true, timeout: 300000, stdio: 'inherit' },
  );

function tarEntry(name, body) {
  const data = Buffer.from(body),
    head = Buffer.alloc(512);
  for (const [at, value] of [
    [0, name],
    [100, '0000644'],
    [108, '0000000'],
    [116, '0000000'],
    [124, data.length.toString(8).padStart(11, '0')],
    [136, '00000000000'],
    [148, '        '],
    [156, '0'],
    [257, 'ustar'],
    [263, '00'],
  ])
    head.write(value, at);
  head.write(
    head
      .reduce((a, b) => a + b, 0)
      .toString(8)
      .padStart(6, '0') + '\0 ',
    148,
  );
  return Buffer.concat([head, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
function appendSettings(gzip) {
  const tar = gunzipSync(gzip, { maxOutputLength: 64 * 1024 * 1024 });
  let end = 0;
  while (end + 512 <= tar.length && tar[end] !== 0) {
    const size = parseInt(
      tar
        .toString('ascii', end + 124, end + 136)
        .replace(/\0/g, '')
        .trim(),
      8,
    );
    if (!Number.isSafeInteger(size)) throw new Error('Invalid release archive.');
    end += 512 + Math.ceil(size / 512) * 512;
  }
  if (end + 512 > tar.length) throw new Error('Truncated release archive.');
  return Buffer.concat([
    tar.subarray(0, end),
    tarEntry(
      'etc/wsl.conf',
      '[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n',
    ),
    tarEntry('etc/tracecode-engine', marker + '\n'),
    Buffer.alloc(1024),
  ]);
}
export async function setupEngine() {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw new Error(
      'The managed runner requires Windows x64 with WSL 2. Docker Engine or Podman can also supply the local Linux runtime.',
    );
  const location = path.join(process.env.LOCALAPPDATA, 'TraceCode', 'engine-v1');
  const list = spawnSync('wsl.exe', ['--list', '--quiet'], { windowsHide: true, timeout: 12000 });
  if (list.error?.code === 'ETIMEDOUT')
    throw Error(
      'Windows Subsystem for Linux did not respond. Check WSL on this computer, then retry setup.',
    );
  if (list.error || list.status !== 0)
    throw Error(
      'Windows Subsystem for Linux could not list local runners. Check that WSL 2 is available, then retry setup.',
    );
  const names = list.stdout
    .toString('utf16le')
    .split(/[\r\n]+/)
    .map((x) => x.trim());
  if (names.some((n) => n.toLowerCase() === distro.toLowerCase())) {
    const result = spawnSync(
      'wsl.exe',
      ['--distribution', distro, '--cd', '/', '--exec', 'cat', '/etc/tracecode-engine'],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 },
    );
    if (result.stdout?.trim() !== marker)
      throw new Error('An existing WSL distribution already owns the runner name.');
  } else {
    if (existsSync(location) && readdirSync(location).length)
      throw new Error('The runner installation directory is already in use.');
    const temp = mkdtempSync(path.join(os.tmpdir(), 'tracecode-image-'));
    try {
      const response = await fetch(
        'https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/' + release,
        { signal: AbortSignal.timeout(60000) },
      );
      if (!response.ok) throw new Error('Alpine download returned HTTP ' + response.status);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== checksum)
        throw new Error('The Alpine release checksum differs.');
      const archive = path.join(temp, 'engine.tar');
      writeFileSync(archive, appendSettings(bytes));
      mkdirSync(location, { recursive: true });
      execFileSync('wsl.exe', ['--import', distro, location, archive, '--version', '2'], {
        windowsHide: true,
        timeout: 120000,
        stdio: 'inherit',
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  wsl('/sbin/apk', 'add', '--no-cache', 'docker');
  wsl(
    'sh',
    '-c',
    'test "$(cat /etc/tracecode-engine)" = tracecode-oci-engine-v1 && (docker info >/dev/null 2>&1 || { nohup dockerd </dev/null >/var/log/tracecode-docker.log 2>&1 & }); for n in $(seq 1 45); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; tail -20 /var/log/tracecode-docker.log; exit 1',
  );
  console.log('TraceCode local Linux engine is ready.');
}
