import path from 'node:path';
import { createHash } from 'node:crypto';
import { portableCommand, bindPortable } from '../coding/portable-command.js';
import { locationOperand, directoryAt } from '../coding/terminal-language.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const allowedEnvironment = {
  PORT: (v) => /^[1-9]\d{0,4}$/.test(v) && Number(v) < 65536,
  HOST: (v) => ['127.0.0.1', 'localhost', '0.0.0.0', '::1'].includes(v),
  NODE_ENV: (v) => ['production', 'test', 'development'].includes(v),
};
function wrapper(body) {
  if (typeof body !== 'string' || body.length > 8192) return null;
  const match = /^(cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(.+)$/i.exec(body.trim());
  if (!match) return null;
  const program = match[1],
    cmd = /^cmd/i.test(program);
  const flags = cmd
    ? /^(\/d)\s+(\/c)\s+(.+)$/i.exec(match[2])
    : /^((?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*)(-Command|-c|-File)\s+(.+)$/i.exec(match[2]);
  if (!flags) return null;
  const arg = flags[3].trim();
  let content = arg;
  // A single outer quoted argument is required for a command with whitespace.
  // Only accept quoting with identical literal meaning for the npm parent shell.
  if (arg[0] === '"' || arg[0] === "'") {
    if (arg.at(-1) !== arg[0] || arg.length < 2) return null;
    content = arg.slice(1, -1);
    if (content.includes(arg[0]) || (arg[0] === '"' && /[$\x60]|\\[\\"]/.test(content))) return null;
  } else if (!/^[A-Za-z0-9_.\/-]+(?: [A-Za-z0-9_.\/-]+)*$/.test(arg)) return null;
  const options = cmd
    ? [flags[1], flags[2]]
    : [...flags[1].trim().split(/\s+/).filter(Boolean), flags[2]];
  const dialect = cmd ? 'cmd' : /^pwsh/i.test(program) ? 'pwsh' : 'powershell';
  const file = cmd ? /^[^;&|\r\n]+\.(?:bat|cmd)$/i.test(content) : flags[2].toLowerCase() === '-file';
  return { native: [program, ...options, content], dialect, content, file };
}
function sourceCommand(body, compiled, scriptDir) {
  const ps = compiled.dialect !== 'cmd',
    env = Object.create(null),
    commands = [];
  let executable = false;
  for (const line of body.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const literal = line.trim();
    if (!literal || (ps ? /^#/ : /^(?:@?rem(?:\s|$)|::|@?echo\s+off$)/i).test(literal)) continue;
    const assignment = ps
      ? /^\$env:([A-Z_]+)\s*=\s*(['"])([a-zA-Z0-9.:_-]+)\2\s*;?$/i.exec(literal)
      : /^@?set\s+"([A-Z_]+)=([a-zA-Z0-9.:_-]+)"$/i.exec(literal);
    if (assignment) {
      const key = assignment[1].toUpperCase(),
        val = assignment[ps ? 3 : 2];
      if (executable || !Object.hasOwn(allowedEnvironment, key) || !allowedEnvironment[key](val))
        return null;
      env[key] = val;
      continue;
    }
    executable = true;
    // A file's own directory is constant for this captured source. A different
    // expression or a shell expansion anywhere else stays under its native shell.
    if (ps && /^Set-Location\s+-LiteralPath\s+\$PSScriptRoot\s+-ErrorAction\s+Stop;?$/i.test(literal)) {
      if (commands.length) return null;
      commands.push('Set-Location -LiteralPath ' + quotePS(scriptDir) + ' -ErrorAction Stop');
      continue;
    }
    if (!ps && /^@?cd\s+\/d\s+"%~dp0"\s*\|\|\s*exit\s+\/b\s+1$/i.test(literal)) {
      if (commands.length) return null;
      commands.push('cd /d "' + scriptDir + '" &&');
      continue;
    }
    if (!ps && literal.endsWith('&&')) return null;
    commands.push(literal);
  }
  if (!commands.length) return null;
  let text;
  if (ps) text = commands.join('\n');
  else {
    // A newline in a batch file does not imply success. Only an explicit
    // guard can authorize lowering a fallible directory prelude.
    if (commands.slice(0, -1).some((s) => !s.endsWith('&&'))) return null;
    text = commands.join(' ');
  }
  return { text, env };
}
const quotePS = (s) => "'" + s.replaceAll("'", "''") + "'";
export function capturedTypes(files) {
  let directories;
  return (file) => {
    if (!file) return 'directory';
    if (files.has(file)) return 'file';
    if (!directories) {
      directories = new Set();
      for (const f of files.keys()) {
        let d = path.posix.dirname(f);
        while (d !== '.' && !directories.has(d)) {
          directories.add(d);
          d = path.posix.dirname(d);
        }
      }
    }
    return directories.has(file) ? 'directory' : 'missing';
  };
}
export async function portableStartup(snapshot, dir, manifest, script, read, type) {
  if (!script) return null;
  const records = [],
    seen = new Set(),
    queue = [script];
  let primary,
    authored = false;
  const manifestFile = path.posix.join(dir, 'package.json');
  const files = snapshot.files;
  for (let i = 0; i < queue.length && i < 24; i++) {
    const key = queue[i];
    if (seen.has(key)) continue;
    seen.add(key);
    const body = manifest.scripts?.[key];
    if (typeof body !== 'string') continue;
    authored ||= Boolean(manifest.scripts['pre' + key]);
    for (const hook of ['pre' + key, 'post' + key])
      if (!/^(?:pre|post)/.test(key) && Object.hasOwn(manifest.scripts, hook)) queue.push(hook);
    const alias = /^(?:npm|pnpm|yarn)\s+run\s+([\w:-]+)$/.exec(body.trim());
    if (alias) {
      queue.push(alias[1]);
      continue;
    }
    const candidate = wrapper(body);
    if (!candidate) continue;
    let text = candidate.content,
      source,
      sourceHash,
      env = {};
    if (candidate.file) {
      const relative = locationOperand(text, true);
      if (!relative || relative.startsWith('..') || !/\.(?:ps1|cmd|bat)$/i.test(relative)) continue;
      source = directoryAt(dir, relative);
      if (!source || !files.has(source) || files.get(source).size > 32768) continue;
      const raw = await read(source);
      sourceHash = hash(raw);
      if (files.get(source).hash && files.get(source).hash !== sourceHash) continue;
      const anchor = path.posix.relative(dir || '.', path.posix.dirname(source)) || '.';
      if (/["\r\n%!\x60]/.test(anchor)) continue;
      const parsed = sourceCommand(raw, candidate, anchor);
      if (!parsed) continue;
      ({ text, env } = parsed);
    }
    const virtual =
      candidate.dialect === 'cmd' ? ['cmd', '/d', '/c', text] : [candidate.dialect, '-Command', text];
    const plan = portableCommand(virtual, dir);
    if (!plan || plan.argv[0] !== 'node' || plan.argv[1]?.startsWith('-')) continue;
    let bound;
    try {
      bound = bindPortable(plan, type);
    } catch {
      continue;
    }
    if (!bound) continue;
    const entry = directoryAt(bound.cwd, locationOperand(bound.argv[1], false));
    if (!entry || !files.has(entry)) continue;
    const record = {
      manifest: manifestFile,
      key,
      body,
      bodyHash: hash(body),
      native: candidate.native,
      source,
      sourceHash,
      argv: plan.argv,
      cwd: plan.cwd,
      directories: plan.directories,
      entry,
      env,
      dialect: candidate.dialect,
    };
    const serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized) > 96 * 1024) continue;
    record.id = hash(serialized);
    records.push(record);
    if (key === script || (!primary && aliasTarget(manifest.scripts, script, key))) primary = record;
  }
  return records.length ? { records, primary, authored } : null;
}
function aliasTarget(scripts, first, key) {
  const seen = new Set();
  for (let s = first; s && !seen.has(s) && seen.size < 12;) {
    seen.add(s);
    s = /^(?:npm|pnpm|yarn)\s+run\s+([\w:-]+)$/.exec(scripts[s]?.trim() ?? '')?.[1];
    if (s === key) return true;
  }
  return false;
}
export function stageStartup(manifestFile, contents, records) {
  const selected = records.filter((s) => s.manifest === manifestFile);
  if (!selected.length) return contents;
  const m = JSON.parse(contents.toString('utf8'));
  for (const spec of selected) {
    if (typeof m.scripts?.[spec.key] !== 'string' || hash(m.scripts[spec.key]) !== spec.bodyHash)
      throw Error('The captured startup declaration changed before staging.');
    const depth = manifestFile.split('/').length - 1;
    m.scripts[spec.key] = 'node ' + '../'.repeat(depth) + '.tracecode/portable-launch.cjs ' + spec.id;
  }
  return Buffer.from(JSON.stringify(m));
}
