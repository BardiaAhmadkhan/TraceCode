'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');

function executable(name, env) {
  for (const folder of (env.PATH ?? '').split(path.delimiter)) {
    if (!folder) continue;
    const file = path.resolve(folder, name);
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch {}
  }
}
function inspected(root, relative, digest, limit, message) {
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + path.sep)) throw Error(message);
  let fd;
  try {
    if (path.relative(file, fs.realpathSync.native(file)) !== '') throw Error(message);
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > limit) throw Error(message);
    const bytes = Buffer.alloc(st.size);
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw Error(message);
      offset += n;
    }
    if (
      fs.fstatSync(fd).size !== st.size ||
      createHash('sha256').update(bytes).digest('hex') !== digest
    )
      throw Error(message);
    return bytes;
  } catch {
    throw Error(message);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function main() {
  const [id, ...extra] = process.argv.slice(2);
  if (!/^[a-f0-9]{64}$/.test(id ?? '')) throw Error('Invalid startup record.');
  const root = path.dirname(__dirname);
  const spec = JSON.parse(
    inspected(
      __dirname,
      'launch-' + id + '.json',
      id,
      96 * 1024,
      'The startup record changed after planning. Reopen the project to prepare a fresh launch.',
    ),
  );
  if (
    !Array.isArray(spec.argv) ||
    spec.argv[0] !== 'node' ||
    !Array.isArray(spec.native) ||
    !['cmd', 'powershell', 'pwsh'].includes(spec.dialect)
  )
    throw Error('Invalid captured startup command.');
  const env = { ...process.env, npm_lifecycle_script: spec.body };
  const isNative = executable(spec.native[0], env);
  let cwd = process.cwd(),
    program = isNative,
    args;
  if (isNative) args = spec.native.slice(1);
  else {
    if (spec.source)
      inspected(
        root,
        spec.source,
        spec.sourceHash,
        32768,
        'The startup script changed after capture. Reopen the project to inspect its current command.',
      );
    for (const rel of spec.directories) {
      const folder = path.resolve(root, rel);
      if (
        (folder !== root && !folder.startsWith(root + path.sep)) ||
        !fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() ||
        path.relative(folder, fs.realpathSync.native(folder)) !== ''
      )
        throw Error('A required startup folder changed after capture.');
    }
    cwd = path.resolve(root, spec.cwd);
    if (cwd !== root && !cwd.startsWith(root + path.sep))
      throw Error('The startup folder is outside the project.');
    if (
      ['node', 'node.exe', 'node.cmd', 'node.bat', 'node.com', 'node.ps1'].some((n) =>
        fs.lstatSync(path.join(cwd, n), { throwIfNoEntry: false }),
      )
    )
      throw Error(
        'A project-local Node launcher is present. The captured portable command no longer identifies one program.',
      );
    program = executable('node', env) ?? process.execPath;
    args = spec.argv.slice(1);
    Object.assign(env, spec.env, { PWD: cwd });
  }
  const child = spawn(program, [...args, ...extra], {
    cwd,
    env,
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  });
  const signals = new Map();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const forward = () => {
      try {
        child.kill(signal);
      } catch {}
    };
    signals.set(signal, forward);
    process.on(signal, forward);
  }
  child.once('error', (error) => {
    console.error('The captured startup program could not be launched.');
    process.exitCode = error.code === 'ENOENT' ? 127 : 126;
  });
  child.once('close', (code, signal) => {
    for (const [name, listener] of signals) process.off(name, listener);
    if (process.exitCode) return;
    const status = code ?? 128 + (os.constants.signals[signal] ?? 1);
    process.exitCode = !isNative && spec.dialect !== 'cmd' && status !== 0 ? 1 : status;
  });
}
try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
