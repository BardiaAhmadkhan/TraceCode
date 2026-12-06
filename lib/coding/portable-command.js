import path from 'node:path';
import {
  compiledShell,
  locationInstruction,
  moveLocation,
  locationOperand,
} from './terminal-language.js';

const scripts = {
  node: /\.[cm]?js$/i,
  python: /\.py$/i,
  python3: /\.py$/i,
  ruby: /\.rb$/i,
  php: /\.php$/i,
};
const packageManagers = new Set(['npm', 'pnpm', 'yarn']);
const scriptName = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;

// Lower a fully literal wrapper around one portable program. Opaque user programs
// keep their original invocation. Binding a folder is distinct from approving code.
function portableProgram(words, windows) {
  const [raw, ...args] = words;
  let program = raw;
  if (windows) {
    // Native argv binding differs across PowerShell generations and cmd shims
    // for empty parameters, embedded quotes and terminal backslashes.
    if (args.some((v) => !v || v.includes('"') || v.endsWith('\\') || v === '--%')) return null;
    program = raw.toLowerCase().replace(/\.exe$/, '');
    if (/^(npm|pnpm|yarn)\.cmd$/.test(program)) program = program.slice(0, -4);
  }
  if (Object.hasOwn(scripts, program)) {
    let index = 0;
    if (program === 'node' && ['--check', '-c', '--test'].includes(args[0])) index = 1;
    if (program === 'php' && args[0] === '-l') index = 1;
    if (program === 'ruby' && args[0] === '-c') index = 1;
    const operand = locationOperand(args[index], windows);
    if (!operand || operand.split('/').includes('..') || !scripts[program].test(operand)) return null;
    args[index] = path.posix.normalize(operand);
    return [program, ...args];
  }
  if (packageManagers.has(program)) {
    const named = ['run', 'run-script'].includes(args[0]) && scriptName.test(args[1] ?? '');
    const shortcut = ['test', 'start'].includes(args[0]);
    if (!named && !shortcut) return null;
    const rest = args.slice(named ? 2 : 1);
    if (rest.length && rest[0] !== '--') return null;
    if (windows && rest.slice(1).some((v) => !/^[\p{L}\p{N} .,:_/@+=-]+$/u.test(v))) return null;
    return [program, ...args];
  }
  if (
    ((program === 'cargo' && ['test', 'check', 'build'].includes(args[0])) ||
      (program === 'go' && args[0] === 'test') ||
      (program === 'dotnet' && ['test', 'build'].includes(args[0]))) &&
    args.slice(1).every((v) => /^[\w./:+-]+$/.test(v) && !v.includes('..\\'))
  ) {
    return [program, ...args];
  }
  return null;
}
export function portableCommand(argv, cwd = '', shell = compiledShell(argv)) {
  if (!shell || shell.text.length > 8192) return null;
  const steps = shell.steps;
  if (!steps?.length || steps.some((s) => s.redirected || s.discard)) return null;
  const windows = shell.dialect !== 'sh',
    program = portableProgram(steps.at(-1).words, windows);
  if (!program) return null;
  let location = { cwd, stack: [] };
  const directories = new Set(cwd ? [cwd] : []);
  for (let i = 0; i < steps.length - 1; i++) {
    const op = locationInstruction(steps[i].words, shell.dialect),
      next = steps[i + 1].join;
    if (!op || (next !== '&&' && !(op.stop && [';', '\n', '\r\n'].includes(next)))) return null;
    const destination = moveLocation(location, op);
    if (!destination) return null;
    location = destination;
    directories.add(location.cwd);
  }
  return { argv: program, cwd: location.cwd, directories: [...directories], dialect: shell.dialect };
}

// A shell that searches the current directory may resolve a project shim. Such
// a wrapper must never be silently substituted with a system tool.
export function bindPortable(plan, type) {
  if (!plan) return null;
  for (const dir of plan.directories)
    if (type(dir) !== 'directory')
      throw Error(
        'The selected project folder is unavailable. Check the folder before running this command.',
      );
  if (plan.dialect !== 'sh') {
    const name = plan.argv[0];
    for (const ext of ['', '.exe', '.cmd', '.bat', '.com', '.ps1']) {
      const shim = path.posix.join(plan.cwd, name + ext);
      try {
        if (type(shim) !== 'missing') return null;
      } catch {
        return null;
      }
    }
  }
  return plan;
}

// Import and check shell availability in the same guest round trip. All project
// values are positional arguments; the submitted command is never evaluated here.
export function importInvocation(wrapper) {
  if (!wrapper) return ['tar', '-xf', '-'];
  return [
    '/bin/sh',
    '-c',
    'tar -xf - >/dev/null || exit 1\ncd "./$2" || exit 1\ncandidate=$(command -v "$1") || candidate=\nif [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then printf native; else printf portable; fi',
    'tracecode-import',
    wrapper.argv[0],
    wrapper.cwd || '.',
  ];
}
export function guestInvocation(argv, cwd, wrapper, receipt) {
  if (!wrapper) return { argv, cwd };
  if (receipt === 'native') return { argv: wrapper.argv, cwd: wrapper.cwd, form: 'native-shell' };
  if (receipt === 'portable') return { argv, cwd, form: 'portable-program' };
  throw Error('The isolated command workspace could not verify its shell.');
}
