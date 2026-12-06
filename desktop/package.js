import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };

if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Build the portable desktop release on Windows x64.');
const root = fileURLToPath(new URL('../', import.meta.url)),
  out = path.join(root, 'output', 'package'),
  cache = path.join(root, '.tracecode', 'npm-cache');
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Use npm run dist:desktop.');
const run = (command, args, cwd = root) =>
  execFileSync(command, args, { cwd, stdio: 'inherit', windowsHide: true });
const sha = async (name) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(name)) hash.update(chunk);
  return hash.digest('hex');
};
const scratch = await mkdtemp(path.join(os.tmpdir(), 'tracecode-distribution-')),
  portable = path.join(scratch, 'portable'),
  app = path.join(portable, 'app');
const version = '24.12.0';
async function runtime(name, local, url, wanted) {
  const destination = path.join(portable, 'runtime', name);
  if (existsSync(local) && (await sha(local)) === wanted) await copyFile(local, destination);
  else {
    const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (!response.ok)
      throw new Error('Could not download the pinned runtime artifact: HTTP ' + response.status);
    await pipeline(response.body, createWriteStream(destination, { flags: 'wx' }));
  }
  if ((await sha(destination)) !== wanted) throw new Error('Runtime checksum mismatch: ' + name);
}
async function removeOwned(base, target) {
  const canonical = await realpath(target);
  const rel = path.relative(await realpath(base), canonical);
  if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel))
    throw new Error('Unexpected packaging cleanup path.');
  await rm(canonical, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
try {
  await mkdir(out, { recursive: true });
  await mkdir(app, { recursive: true });
  await mkdir(path.join(portable, 'runtime'));
  run('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.join(root, 'desktop', 'Build.ps1'),
  ]);
  await cp(path.join(root, 'output/desktop/win-x64-' + pkg.version), portable, { recursive: true });
  await runtime(
    'node.exe',
    process.execPath,
    'https://nodejs.org/dist/v' + version + '/win-x64/node.exe',
    '2ffe3acc0458fdde999f50d11809bbe7c9b7ef204dcf17094e325d26ace101d8',
  );
  await runtime(
    'LICENSE.txt',
    path.join(root, '.tracecode/build/NODE-LICENSE'),
    'https://raw.githubusercontent.com/nodejs/node/v' + version + '/LICENSE',
    '537308465103a306d0e3eecf42632b4ff1b48aaaec044e9fc10a78c81fd00b34',
  );
  const packed = JSON.parse(
    execFileSync(
      process.execPath,
      [npm, 'pack', '--json', '--cache', cache, '--pack-destination', scratch],
      {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      },
    ),
  )[0];
  const tarball = path.join(scratch, packed.filename);
  run('tar.exe', ['-xzf', tarball, '-C', app, '--strip-components', '1']);
  await copyFile(path.join(root, 'package-lock.json'), path.join(app, 'package-lock.json'));
  run(
    process.execPath,
    [
      npm,
      'ci',
      '--omit=dev',
      '--include=optional',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--cache',
      cache,
    ],
    app,
  );
  const pty = path.join(app, 'node_modules', 'node-pty');
  for (const entry of await readdir(path.join(pty, 'prebuilds'), { withFileTypes: true }))
    if (entry.isDirectory() && entry.name !== 'win32-x64')
      await removeOwned(pty, path.join(pty, 'prebuilds', entry.name));
  for (const sub of ['prebuilds/win32-x64', 'prebuilds/win32-x64/conpty']) {
    for (const entry of await readdir(path.join(pty, sub), { withFileTypes: true }))
      if (entry.isFile() && entry.name.endsWith('.pdb'))
        await removeOwned(pty, path.join(pty, sub, entry.name));
  }
  // Build inputs and debug symbols are unnecessary in the already-compiled portable host.
  await removeOwned(app, path.join(app, 'desktop'));
  for (const name of ['LICENSE', 'README.md'])
    await copyFile(path.join(root, name), path.join(portable, name));
  const runtimeExe = path.join(portable, 'runtime', 'node.exe');
  run(
    runtimeExe,
    [
      '-e',
      "const t=require('node-pty').spawn(process.execPath,['-p','42']);let data='';t.onData(v=>data+=v);t.onExit(e=>process.exit(e.exitCode||(!data.includes('42')?1:0)))",
    ],
    app,
  );
  const zipName = 'TraceCode-' + pkg.version + '-windows-x64.zip',
    zip = path.join(scratch, zipName);
  run('tar.exe', ['-a', '-cf', zip, '-C', portable, '.']);
  await copyFile(zip, path.join(out, zipName));
  await copyFile(tarball, path.join(out, packed.filename));
  console.log(
    JSON.stringify(
      {
        zip: zipName,
        bytes: (await stat(zip)).size,
        sha256: await sha(zip),
        npm: packed.filename,
        npmSha256: await sha(tarball),
      },
      null,
      2,
    ),
  );
} finally {
  if (
    path.dirname(await realpath(scratch)) === (await realpath(os.tmpdir())) &&
    path.basename(scratch).startsWith('tracecode-distribution-')
  )
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 });
}
