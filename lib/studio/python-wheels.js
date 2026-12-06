import { entry } from './archive.js';
import { createHash } from 'node:crypto';
import { checkPublicPackages } from './package-advisories.js';
import path from 'node:path';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { quarantineStream, scanLaunchInput } from './launch-scan.js';

const wheels = '/tmp/tc-wheels';
const inventory = [
  'import hashlib,json,pathlib,sys',
  'p=pathlib.Path(sys.argv[1])',
  'def inspect(f):',
  ' h=hashlib.sha256()',
  ' with f.open("rb") as r:',
  '  for b in iter(lambda:r.read(1048576),b""): h.update(b)',
  ' return [f.name,f.stat().st_size,h.hexdigest()]',
  'print(json.dumps([inspect(f) for f in sorted(p.iterdir()) if f.is_file() and not f.is_symlink()]))',
].join('\n');
export function wheelSetKey(imageId, names) {
  return JSON.stringify([imageId, [...names].sort()]);
}
export async function fetchWheels(runner, names, key) {
  const s = runner.session;
  if (!names.length) return [];
  const prior = runner.snapshot.wheelCache;
  if (prior?.key === key) {
    s.log('Reusing wheel files from this project session.');
    await scanLaunchInput(s, prior.rows.length + ' cached Python wheels', prior.folder);
    await verifyAdvisories(s, prior.rows);
    async function* archive() {
      for (const [name, size, hash] of prior.rows) {
        const bytes = await readFile(path.join(prior.folder, name));
        if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== hash)
          throw Error('A cached wheel changed. Reopen the project to resolve it again.');
        yield* entry(name, bytes, 0o444);
      }
      yield Buffer.alloc(1024);
    }
    await runner.execute(['mkdir', '-p', wheels], { dir: '/tmp' });
    await runner.execute(['tar', '-xf', '-'], { dir: wheels, input: archive(), timeout: 180000 });
    return prior.rows;
  }
  const original = await download(runner, names, wheels);
  let selected = original;
  let folder = await capture(runner, original, wheels);
  let retained = false;
  try {
    const alternate = await compatibleAlternative(runner, names, original);
    if (alternate) {
      const previous = folder;
      folder = alternate.folder;
      selected = alternate.rows;
      await rm(previous, { recursive: true, force: true, maxRetries: 4 });
    }
    runner.snapshot.wheelCache = { key, folder, rows: selected };
    retained = true;
    if (prior) await rm(prior.folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
    return selected;
  } finally {
    if (!retained) await rm(folder, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function compatibleAlternative(runner, names, original) {
  const s = runner.session,
    abi = await loggerContract(runner, original, wheels);
  if (abi?.status !== 'incompatible') return;
  s.log('The resolved FastAPI telemetry call does not fit the OpenTelemetry logger signature.');
  if (names.some((n) => /^opentelemetry[-_.]api(?=[^a-z0-9_.-])/i.test(n))) {
    s.log('Keeping the project’s declared OpenTelemetry API constraint.');
    return;
  }
  const alternate = wheels + '-compatible';
  let folder,
    selected = false;
  try {
    let rows;
    try {
      rows = await download(
        runner,
        [...names, 'fastapi==' + abi.framework, 'opentelemetry-api!=' + abi.provider],
        alternate,
        wheels,
      );
    } catch (error) {
      if (
        s.signal.aborted ||
        !/ResolutionImpossible|conflicting dependencies|No matching distribution found/i.test(
          error.message,
        )
      )
        throw error;
      s.log(
        'The original project requirements constrain the available versions. Keeping the original resolution.',
      );
      return;
    }
    folder = await capture(runner, rows, alternate);
    const checked = await loggerContract(runner, rows, alternate);
    if (checked?.status !== 'compatible') {
      await verifyAdvisories(s, original);
      s.log('The alternate signature could not be verified. Keeping the original resolution.');
      return;
    }
    await runner.execute(
      [
        'python',
        '-I',
        '-c',
        'import shutil,os; shutil.rmtree("/tmp/tc-wheels"); os.rename("/tmp/tc-wheels-compatible","/tmp/tc-wheels")',
      ],
      { dir: '/tmp' },
    );
    s.log(
      'Verified the FastAPI ' +
        checked.framework +
        ' logger call against OpenTelemetry API ' +
        checked.provider +
        '.',
    );
    selected = true;
    return { folder, rows };
  } finally {
    if (!selected) {
      if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 4 });
      // The sandbox itself is also released if dependency acquisition fails.
      if (!s.signal.aborted)
        await runner
          .execute(
            [
              'python',
              '-I',
              '-c',
              'import shutil; shutil.rmtree("/tmp/tc-wheels-compatible",ignore_errors=True)',
            ],
            { dir: '/tmp' },
          )
          .catch(() => {});
    }
  }
}

async function loggerContract(runner, rows, dir) {
  const pkg = (name) => rows.find(([file]) => file.toLowerCase().startsWith(name + '-'))?.[0];
  const framework = pkg('fastapi'),
    provider = pkg('opentelemetry_api');
  if (!framework || !provider) return;
  const versions = [framework, provider].map((n) => n.split('-')[1]);
  if (!versions.every((v) => /^[a-z0-9_.+!]+$/i.test(v))) return;
  const script = await readFile(new URL('./guest/wheel-signature.py', import.meta.url), 'utf8');
  try {
    const result = await runner.execute(
      [
        'python',
        '-I',
        '-c',
        script,
        dir + '/' + framework,
        dir + '/' + provider,
        'fastapi.telemetry._asgi',
        'NativeTelemetry',
        '__call__',
        'opentelemetry',
        '_logs',
        'get_logger',
      ],
      { dir: '/tmp', timeout: 15000, maxBytes: 4096 },
    );
    const status = JSON.parse(result.toString());
    return { status, framework: versions[0], provider: versions[1] };
  } catch (error) {
    runner.session.signal.throwIfAborted();
    return undefined;
  }
}

async function download(runner, names, dest, previous) {
  const s = runner.session;
  s.phase('installing');
  s.log('Resolving binary wheels in an empty sandbox.');
  await runner.execute(
    [
      'python',
      '-I',
      '-m',
      'pip',
      '--isolated',
      'download',
      '--no-cache-dir',
      '--only-binary=:all:',
      '--index-url',
      'https://pypi.org/simple',
      ...(previous ? ['--find-links', previous] : []),
      '--dest',
      dest,
      ...names,
    ],
    { dir: '/tmp', timeout: 900000, maxBytes: 16 * 1024 * 1024, onOutput: s.log },
  );
  const rows = JSON.parse(
    (await runner.execute(['python', '-I', '-c', inventory, dest], { dir: '/tmp' })).toString(),
  );
  const limit = 512 * 1024 * 1024;
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 512 ||
    rows.some(
      ([name, size, hash]) =>
        !(
          /^[a-z0-9][a-z0-9_.+!-]{1,230}\.whl$/i.test(name) &&
          Number.isSafeInteger(size) &&
          size > 0 &&
          size <= limit &&
          /^[a-f0-9]{64}$/.test(hash)
        ),
    ) ||
    rows.reduce((a, r) => a + r[1], 0) > 1200 * 1024 * 1024
  )
    throw Error('The resolved wheel set exceeds the scan limits or has an unexpected filename.');
  return rows;
}

async function capture(runner, rows, directory) {
  const s = runner.session;
  const folder = await mkdtemp(path.join(runner.snapshot.parent, 'wheels-'));
  let retained = false;
  try {
    s.phase('scanning');
    for (const [name, size, hash] of rows) {
      const actual = await quarantineStream(
        runner.process(['cat', directory + '/' + name], '/tmp'),
        path.join(folder, name),
        size,
        s.signal,
      );
      if (actual.bytes !== size || actual.hash !== hash)
        throw Error('A downloaded wheel changed before scanning.');
    }
    await scanLaunchInput(s, rows.length + ' Python wheels', folder);
    await verifyAdvisories(s, rows);
    retained = true;
    return folder;
  } finally {
    if (!retained) await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
}
async function verifyAdvisories(s, rows) {
  await checkPublicPackages(
    s,
    rows.map(([file]) => {
      const [name, version] = file.split('-');
      return { ecosystem: 'PyPI', name: name.replaceAll('_', '-').toLowerCase(), version };
    }),
  );
  s.security.packages = rows.map(([filename, size, sha256]) => ({ filename, size, sha256 }));
}
export async function installWheels(runner, rows) {
  if (!rows.length) return;
  const s = runner.session;
  s.phase('installing');
  const check = JSON.parse(
    (await runner.execute(['python', '-I', '-c', inventory, wheels], { dir: '/tmp' })).toString(),
  );
  if (JSON.stringify(check) !== JSON.stringify(rows))
    throw Error('The wheel set changed after scanning.');
  await runner.execute(
    [
      'python',
      '-I',
      '-m',
      'pip',
      '--isolated',
      'install',
      '--no-cache-dir',
      '--no-index',
      '--no-deps',
      '--no-compile',
      '--target',
      '/tmp/tc-python',
      ...rows.map(([n]) => wheels + '/' + n),
    ],
    { dir: '/tmp', timeout: 600000, onOutput: s.log },
  );
  await runner.execute(['python', '-I', '-c', 'import shutil; shutil.rmtree("/tmp/tc-wheels")'], {
    dir: '/tmp',
  });
  s.log('Installed the scanned wheels with the sandbox network disconnected.');
}
