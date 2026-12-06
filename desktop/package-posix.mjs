import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import pins from './posix-pins.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };

export const debianVersion = (release) => release.replace(/-rc\.(?=\d+$)/, '~rc.');

export function targetOptions(args) {
  const target =
    args.find((v) => v.startsWith('--target='))?.slice(9) ?? process.platform + '-' + process.arch;
  if (
    !Object.hasOwn(pins.targets, target) ||
    args.some((v) => v !== '--release' && v !== '--target=' + target)
  )
    throw Error('Choose darwin-arm64, darwin-x64, linux-arm64 or linux-x64.');
  const [platform, arch] = target.split('-');
  return { target, platform, arch, release: args.includes('--release') };
}
export const desktopExecutable = (root, version, platform, arch) =>
  path.join(
    root,
    'output',
    'desktop',
    platform + '-' + arch + '-' + version,
    ...(platform === 'darwin'
      ? ['TraceCode.app', 'Contents', 'MacOS', 'TraceCode']
      : ['tracecode-desktop']),
  );
function run(exe, args, options = {}) {
  const r = spawnSync(exe, args, { stdio: 'inherit', ...options });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error(path.basename(exe) + ' failed (' + (r.signal ?? r.status) + ')');
  return r.stdout;
}
async function sha(file) {
  const h = createHash('sha256');
  for await (const b of createReadStream(file)) h.update(b);
  return h.digest('hex');
}
async function asset(dir, name, url, hash) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  if (existsSync(file) && (await sha(file)) === hash) return file;
  const temp = file + '.' + randomUUID() + '.part';
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(240000) });
    if (!r.ok || !r.body) throw Error('Download failed for ' + name + ' (HTTP ' + r.status + ')');
    await pipeline(r.body, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    if ((await sha(temp)) !== hash) throw Error('Checksum mismatch for ' + name);
    await fs.rename(temp, file);
    return file;
  } finally {
    await fs.rm(temp, { force: true });
  }
}
async function icons(root, dir) {
  // All platform icons use the existing hand-authored Windows icon's PNG renditions.
  const ico = await fs.readFile(path.join(root, 'desktop', 'TraceCode.ico')),
    blocks = [];
  let png;
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const at = 6 + i * 16,
      w = ico[at] || 256,
      off = ico.readUInt32LE(at + 12),
      size = ico.readUInt32LE(at + 8);
    const tag = { 16: 'icp4', 32: 'icp5', 64: 'icp6', 128: 'ic07', 256: 'ic08' }[w];
    if (!tag) continue;
    const bytes = ico.subarray(off, off + size);
    if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
      throw Error('Unexpected icon encoding');
    const header = Buffer.alloc(8);
    header.write(tag);
    header.writeUInt32BE(bytes.length + 8, 4);
    blocks.push(header, bytes);
    if (w === 256) png = bytes;
  }
  const body = Buffer.concat(blocks),
    head = Buffer.alloc(8);
  head.write('icns');
  head.writeUInt32BE(body.length + 8, 4);
  await fs.writeFile(path.join(dir, 'TraceCode.icns'), Buffer.concat([head, body]));
  await fs.writeFile(path.join(dir, 'TraceCode.png'), png);
}
async function engine(root, dir, o, npm, cache) {
  const work = path.join(dir, 'workbench'),
    runtime = path.join(dir, 'runtime');
  await fs.mkdir(work);
  await fs.mkdir(runtime);
  const stem = 'node-v' + pins.node + '-' + o.target,
    archive = await asset(
      cache,
      stem + '.tar.xz',
      'https://nodejs.org/dist/v' + pins.node + '/' + stem + '.tar.xz',
      pins.targets[o.target].node,
    );
  run('tar', ['-xJf', archive, '-C', dir, stem + '/bin/node', stem + '/LICENSE']);
  await fs.rename(path.join(dir, stem, 'bin', 'node'), path.join(runtime, 'node'));
  await fs.copyFile(path.join(dir, stem, 'LICENSE'), path.join(runtime, 'LICENSE.txt'));
  // Use the exact public runtime surface; build scripts, local projects and secrets are excluded.
  for (const name of [
    'bin',
    'lib',
    'sdk',
    'web',
    'examples',
    'docs',
    'package.json',
    'package-lock.json',
    'README.md',
    'LICENSE',
  ])
    await fs.cp(path.join(root, name), path.join(work, name), { recursive: true });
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
      '--os=' + o.platform,
      '--cpu=' + o.arch,
    ],
    { cwd: work },
  );
  const pty = path.join(work, 'node_modules', 'node-pty');
  if (!existsSync(path.join(pty, 'package.json')))
    throw Error('The desktop terminal dependency was not installed.');
  for (const ent of await fs.readdir(path.join(pty, 'prebuilds'), { withFileTypes: true }))
    if (ent.isDirectory() && ent.name !== o.target)
      await fs.rm(path.join(pty, 'prebuilds', ent.name), { recursive: true });
  if (o.platform === 'linux') {
    if (process.platform !== 'linux' || process.versions.node !== pins.node)
      throw Error('Use Linux and Node ' + pins.node + ' for the terminal build.');
    if (o.arch === process.arch)
      run(
        process.execPath,
        [npm, 'rebuild', 'node-pty', '--foreground-scripts', '--no-audit', '--no-fund'],
        { cwd: work },
      );
    else {
      if (o.arch !== 'arm64' || process.arch !== 'x64')
        throw Error('Unsupported Linux cross-build host.');
      const gyp = path.resolve(path.dirname(npm), '../node_modules/node-gyp/bin/node-gyp.js');
      const env = {
        ...process.env,
        CC: 'aarch64-linux-gnu-gcc',
        CXX: 'aarch64-linux-gnu-g++',
        AR: 'aarch64-linux-gnu-ar',
      };
      run(process.execPath, [gyp, 'rebuild', '--arch=arm64'], { cwd: pty, env });
      run(process.execPath, ['scripts/post-install.js'], { cwd: pty, env });
      run(
        'qemu-aarch64',
        [
          '-L',
          '/usr/aarch64-linux-gnu',
          path.join(runtime, 'node'),
          '-e',
          `const assert=require('node:assert/strict');assert.equal(process.arch,'arm64');const p=require('node-pty').spawn('/usr/bin/printf',['TRACE_PTY_OK']);let s='';const t=setTimeout(()=>process.exit(3),12000);p.onData(v=>s+=v);p.onExit(r=>{clearTimeout(t);process.exit(r.exitCode||(!s.includes('TRACE_PTY_OK')?2:0))})`,
        ],
        { cwd: work },
      );
    }
  } else await fs.chmod(path.join(pty, 'prebuilds', o.target, 'spawn-helper'), 0o755);
  if (o.platform === process.platform && o.arch === process.arch)
    run(
      path.join(runtime, 'node'),
      [
        '-e',
        `const p=require('node-pty').spawn(process.execPath,['-p','6*7']);let s='';const timer=setTimeout(()=>process.exit(3),10000);p.onData(v=>s+=v);p.onExit(r=>{clearTimeout(timer);process.exit(r.exitCode||(!s.includes('42')?2:0))})`,
      ],
      { cwd: work },
    );
  return [work, runtime];
}
// Packager stages in a private temporary folder. An installed /opt or
// /Applications tree also has to be readable by accounts other than its owner.
async function distributionModes(folder) {
  await fs.chmod(folder, 0o755);
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const item = path.join(folder, entry.name);
    if (entry.isDirectory()) await distributionModes(item);
    else if (entry.isFile()) {
      const { mode } = await fs.stat(item),
        target = mode & 0o111 ? 0o755 : 0o644;
      if ((mode & 0o7777) !== target) await fs.chmod(item, target);
    }
  }
}
async function macArtifact(app, dir, dest, o) {
  const native = process.platform === 'darwin';
  if (native) {
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
    if (o.release) {
      const submission = path.join(dir, 'notary-submission.zip');
      run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, submission]);
      run('/usr/bin/xcrun', [
        'notarytool',
        'submit',
        submission,
        '--keychain-profile',
        process.env.TRACECODE_NOTARY_PROFILE,
        '--wait',
      ]);
      run('/usr/bin/xcrun', ['stapler', 'staple', app]);
      run('/usr/bin/xcrun', ['stapler', 'validate', app]);
      run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose', app]);
    }
    const image = path.join(dir, 'image');
    await fs.mkdir(image);
    run('/usr/bin/ditto', [app, path.join(image, 'TraceCode.app')]);
    await fs.symlink('/Applications', path.join(image, 'Applications'));
    run('/usr/bin/hdiutil', [
      'create',
      '-volname',
      'TraceCode',
      '-srcfolder',
      image,
      '-format',
      'UDZO',
      dest,
    ]);
    if (o.release) {
      run('/usr/bin/codesign', [
        '--force',
        '--timestamp',
        '--sign',
        process.env.TRACECODE_SIGN_IDENTITY,
        dest,
      ]);
      run('/usr/bin/xcrun', [
        'notarytool',
        'submit',
        dest,
        '--keychain-profile',
        process.env.TRACECODE_NOTARY_PROFILE,
        '--wait',
      ]);
      run('/usr/bin/xcrun', ['stapler', 'staple', dest]);
      run('/usr/bin/xcrun', ['stapler', 'validate', dest]);
      run('/usr/sbin/spctl', [
        '--assess',
        '--type',
        'open',
        '--context',
        'context:primary-signature',
        '--verbose',
        dest,
      ]);
    }
  } else {
    run('zip', ['-q', '-y', '-r', dest, 'TraceCode.app'], { cwd: path.dirname(app) });
  }
}
async function linuxArtifact(built, dir, dest, o) {
  const deb = path.join(dir, 'deb'),
    appDir = path.join(deb, 'opt', 'tracecode'),
    usr = path.join(deb, 'usr', 'share');
  const apps = path.join(usr, 'applications'),
    icon = path.join(usr, 'icons', 'hicolor', '256x256', 'apps');
  for (const d of [
    path.dirname(appDir),
    apps,
    icon,
    path.join(deb, 'DEBIAN'),
    path.join(deb, 'usr', 'bin'),
  ])
    await fs.mkdir(d, { recursive: true });
  await fs.cp(built, appDir, { recursive: true, verbatimSymlinks: true });
  await fs.chmod(path.join(appDir, 'chrome-sandbox'), 0o4755);
  await fs.symlink(
    '/opt/tracecode/tracecode-desktop',
    path.join(deb, 'usr', 'bin', 'tracecode-desktop'),
  );
  if (o.installer)
    await fs.writeFile(
      path.join(deb, 'usr', 'bin', 'tracecode'),
      '#!/bin/sh\nexec /opt/tracecode/resources/runtime/tracecode "$@"\n',
      { mode: 0o755 },
    );
  await fs.copyFile(path.join(dir, 'TraceCode.png'), path.join(icon, 'tracecode.png'));
  await fs.writeFile(
    path.join(apps, 'org.tracecode.desktop.desktop'),
    '[Desktop Entry]\nType=Application\nName=TraceCode\nExec=/opt/tracecode/tracecode-desktop\nIcon=tracecode\nTerminal=false\nCategories=Development;IDE;\nStartupWMClass=tracecode\n',
  );
  await fs.writeFile(
    path.join(deb, 'DEBIAN', 'control'),
    [
      'Package: tracecode-desktop',
      'Version: ' + debianVersion(pkg.version),
      'Architecture: ' + (o.arch === 'x64' ? 'amd64' : 'arm64'),
      'Maintainer: TraceCode contributors',
      'Section: devel',
      'Priority: optional',
      'Depends: libc6, libgtk-3-0 | libgtk-3-0t64, libnss3, libatk-bridge2.0-0 | libatk-bridge2.0-0t64, libgbm1, libasound2 | libasound2t64, libxss1, libxkbcommon0, libdrm2, ffmpeg' +
        (o.installer ? ', pkexec | policykit-1' : ''),
      'Recommends: clamav, clamav-freshclam',
      'Description: Local TraceCode coding and project inspection desktop',
      '',
    ].join('\n'),
  );
  run('dpkg-deb', ['--root-owner-group', '-Zgzip', '-z3', '--build', deb, dest]);
}
export async function buildDesktop(root, o, distribute) {
  if (!['linux', 'darwin'].includes(process.platform)) throw Error('Use a POSIX build filesystem.');
  if (
    o.release &&
    o.platform === 'darwin' &&
    (process.platform !== 'darwin' ||
      !process.env.TRACECODE_SIGN_IDENTITY?.startsWith('Developer ID Application:') ||
      !process.env.TRACECODE_NOTARY_PROFILE ||
      (o.installer && !process.env.TRACECODE_INSTALLER_IDENTITY?.startsWith('Developer ID Installer:')))
  )
    throw Error(
      'A Mac, a Developer ID Application identity and a notary keychain profile are required for a public macOS release.',
    );
  const npm = process.env.npm_execpath;
  if (!npm) throw Error('Use npm run build:desktop or npm run dist:desktop.');
  const tooling = path.join(root, 'desktop', 'tooling'),
    req = createRequire(path.join(tooling, 'package.json'));
  if (!existsSync(path.join(tooling, 'node_modules', '@electron', 'packager', 'package.json')))
    run(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: tooling });
  const { packager } = await import(pathToFileURL(req.resolve('@electron/packager')).href);
  const cache =
      process.env.TRACECODE_DESKTOP_CACHE || path.join(os.homedir(), '.cache', 'tracecode', 'releases'),
    out = path.join(root, 'output', 'desktop'),
    packages = path.join(root, 'output', 'package');
  await fs.mkdir(out, { recursive: true });
  await fs.mkdir(packages, { recursive: true });
  const dir = await fs.mkdtemp(path.join(out, '.building-')),
    final = path.join(out, o.target + '-' + pkg.version);
  try {
    const zip = 'electron-v' + pins.electron + '-' + o.target + '.zip';
    await asset(
      cache,
      zip,
      'https://github.com/electron/electron/releases/download/v' + pins.electron + '/' + zip,
      pins.targets[o.target].electron,
    );
    const resources = await engine(root, dir, o, npm, cache);
    if (o.installer)
      await fs.copyFile(
        path.join(root, 'desktop/installer/installed.json'),
        path.join(resources[0], 'lib/installation/installed.json'),
      );
    if (o.installer) {
      const cli = path.join(resources[1], 'tracecode');
      await fs.copyFile(path.join(root, 'desktop/installer/tracecode'), cli);
      await fs.chmod(cli, 0o755);
    }
    await icons(root, dir);
    const host = path.join(dir, 'host');
    await fs.cp(path.join(root, 'desktop', 'posix'), host, { recursive: true });
    const hostManifest = JSON.parse(await fs.readFile(path.join(host, 'package.json'), 'utf8'));
    hostManifest.version = pkg.version;
    await fs.writeFile(path.join(host, 'package.json'), JSON.stringify(hostManifest));
    const mac = o.platform === 'darwin',
      nativeMac = mac && process.platform === 'darwin';
    const [built] = await packager({
      dir: host,
      out: path.join(dir, 'bundle'),
      tmpdir: path.join(dir, 'packager-tmp'),
      name: 'TraceCode',
      executableName: mac ? 'TraceCode' : 'tracecode-desktop',
      platform: o.platform,
      arch: o.arch,
      electronVersion: pins.electron,
      electronZipDir: cache,
      icon: path.join(dir, mac ? 'TraceCode.icns' : 'TraceCode.png'),
      appBundleId: 'org.tracecode.desktop',
      appCategoryType: 'public.app-category.developer-tools',
      ...(mac && { extendInfo: { LSMinimumSystemVersion: '13.5' } }),
      ...(mac
        ? JSON.parse(
            run(
              'python3',
              [path.join(root, 'desktop/verify-macos.py'), '--bundle-versions', pkg.version],
              {
                stdio: ['ignore', 'pipe', 'inherit'],
                encoding: 'utf8',
              },
            ),
          )
        : { appVersion: pkg.version, buildVersion: pkg.version }),
      prune: false,
      asar: true,
      extraResource: [resources[1]],
      afterCopyExtraResources: [
        async ({ buildPath }) => {
          const dest = mac
            ? path.join(buildPath, 'TraceCode.app', 'Contents', 'Resources')
            : path.join(buildPath, 'resources');
          await fs.cp(resources[0], path.join(dest, 'workbench'), {
            recursive: true,
            verbatimSymlinks: true,
          });
          await distributionModes(mac ? path.join(buildPath, 'TraceCode.app') : buildPath);
        },
      ],
      ...(nativeMac && {
        osxSign: {
          identity: o.release ? process.env.TRACECODE_SIGN_IDENTITY : '-',
          identityValidation: o.release,
          continueOnError: false,
          preAutoEntitlements: false,
          optionsForFile: () => ({ entitlements: ['com.apple.security.cs.allow-jit'] }),
        },
      }),
    });
    const app = path.join(built, 'TraceCode.app');
    if (mac && !nativeMac) {
      run('rcodesign', ['sign', app]);
    }
    if (mac) run('python3', [path.join(root, 'desktop', 'verify-macos.py'), app, o.arch, pkg.version]);
    let artifact;
    if (distribute) {
      const name =
        'TraceCode-' +
        pkg.version +
        '-' +
        (mac ? 'macos' : 'linux') +
        '-' +
        o.arch +
        (mac && !o.release ? '-development' : '') +
        (o.installer ? (mac ? '.pkg' : '-Setup.deb') : mac ? (nativeMac ? '.dmg' : '.zip') : '.deb');
      artifact = path.join(dir, name);
      if (mac && o.installer) {
        if (o.release) {
          const zip = path.join(dir, 'notary-app.zip');
          run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip]);
          run('/usr/bin/xcrun', [
            'notarytool',
            'submit',
            zip,
            '--keychain-profile',
            process.env.TRACECODE_NOTARY_PROFILE,
            '--wait',
          ]);
          run('/usr/bin/xcrun', ['stapler', 'staple', app]);
        }
        run('python3', [
          path.join(root, 'desktop/installer/macos.py'),
          app,
          o.arch,
          artifact,
          ...(o.release ? ['--release'] : []),
        ]);
      } else if (mac) {
        await macArtifact(app, dir, artifact, o);
        if (nativeMac) run('/usr/bin/hdiutil', ['verify', artifact]);
        else
          run('python3', [
            path.join(root, 'desktop', 'verify-macos.py'),
            artifact,
            o.arch,
            pkg.version,
            '--tamper-test',
          ]);
      } else await linuxArtifact(built, dir, artifact, o);
      await fs.rename(artifact, path.join(packages, name));
      console.log(JSON.stringify({ artifact: name, sha256: await sha(path.join(packages, name)) }));
    }
    await fs.writeFile(path.join(built, '.tracecode-build'), o.target + ' ' + pkg.version);
    if (existsSync(final)) {
      if (
        (await fs.lstat(final)).isSymbolicLink() ||
        (await fs.readFile(path.join(final, '.tracecode-build'), 'utf8')) !==
          o.target + ' ' + pkg.version
      )
        throw Error('Output folder is not owned by this build.');
      await fs.rename(final, path.join(dir, 'previous'));
    }
    try {
      await fs.rename(built, final);
    } catch (e) {
      if (existsSync(path.join(dir, 'previous'))) await fs.rename(path.join(dir, 'previous'), final);
      throw e;
    }
    console.log(desktopExecutable(root, pkg.version, o.platform, o.arch));
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
