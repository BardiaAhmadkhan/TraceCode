import path from 'node:path';
import { parse as toml } from 'smol-toml';

// Erase comments, character literals and strings before recognizing an entry
// declaration. Preserve offsets for file and line evidence.
export function programTokens(code) {
  return code.replace(
    /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60[^\x60]*\x60/g,
    (s) => s.replace(/[^\r\n]/g, ' '),
  );
}
export function cEntry(code) {
  return /\b(?:int|void|auto|signed(?:\s+int)?)\s+main\s*\([^;{}]*\)\s*(?:->\s*int\s*)?\{/.test(
    programTokens(code),
  );
}
export function nativeBuild(files, entry, mains, libs) {
  const sources = files.filter((f) => f === entry || !mains.includes(f)),
    c = sources.filter((f) => f.endsWith('.c')),
    cpp = sources.filter((f) => !f.endsWith('.c'));
  if (!c.length || !cpp.length)
    return [[cpp.length ? 'g++' : 'gcc', ...sources, '-o', '/tmp/tc-application', ...libs]];
  const objects = sources.map((_, i) => '/tmp/tc-unit-' + i + '.o');
  return [
    ...sources.map((f, i) => [f.endsWith('.c') ? 'gcc' : 'g++', '-c', f, '-o', objects[i]]),
    ['g++', ...objects, '-o', '/tmp/tc-application', ...libs],
  ];
}
export function rustPrograms(manifest, dir, files) {
  const pathOf = (n) => path.posix.join(dir, n),
    pkg = manifest.package;
  if (!pkg) return [];
  const bins = new Map();
  if (files.has(pathOf('src/main.rs'))) bins.set(pkg.name, 'src/main.rs');
  if (pkg.autobins !== false) {
    const prefix = pathOf('src/bin') + '/';
    for (const f of files.keys())
      if (f.startsWith(prefix)) {
        const rem = f.slice(prefix.length),
          m = /^([^/]+)\.rs$|^([^/]+)\/main\.rs$/.exec(rem);
        if (m) bins.set(m[1] || m[2], path.posix.relative(dir || '.', f));
      }
  }
  for (const b of manifest.bin ?? [])
    if (b.name) bins.set(b.name, b.path || bins.get(b.name) || 'src/main.rs');
  for (const [name, file] of bins)
    if (!/^[\w.-]+$/.test(name) || !files.has(pathOf(file)))
      throw Error('A declared Cargo binary is missing its source.');
  const selected = pkg['default-run'];
  if (selected && !bins.has(selected))
    throw Error('Cargo default-run does not name a declared binary.');
  return [...bins].map(([name, file]) => ({ name, file, preferred: name === selected }));
}
export async function rustToolchain(nearest, read, minimum) {
  const manifest = nearest('rust-toolchain.toml'),
    plain = nearest('rust-toolchain');
  const pin = manifest
    ? toml(await read(manifest)).toolchain?.channel
    : plain
      ? (await read(plain)).trim()
      : null;
  const version = pin ?? minimum ?? '1.85';
  if (!/^\d+(?:\.\d+){1,2}$/.test(version) && version !== 'stable')
    throw Error('Declare a supported Rust toolchain or use a project container.');
  return { version, manifest: manifest || plain };
}
