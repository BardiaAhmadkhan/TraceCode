import path from 'node:path';
import { portableCommand } from './portable-command.js';
import { shellShape } from './command-shape.js';

// Only literal test runner forms qualify for a locally authored explanation.
// This selects presentation. The command still needs its original one-use consent.
const numeric = (value) => /^[0-9]{1,5}$/.test(value);
const relative = (value) =>
  value === '.' ||
  value === './...' ||
  value
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
    .split(/\/|::/)
    .every((part) => /^[\w][\w.-]*$/.test(part));
const testOptions = {
  go: { '-count': numeric, '-parallel': numeric, '-short': true, '-race': true, '-json': true },
  node: {
    '--test-concurrency': numeric,
    '--test-timeout': numeric,
    '--test-only': true,
    '--test-reporter': (v) => v === 'tap',
  },
  pytest: { '--maxfail': numeric, '--disable-warnings': true, '-x': true },
  unittest: { '-f': true, '--failfast': true, '-b': true, '--buffer': true },
  cargo: { '--offline': true, '--locked': true, '--lib': true, '--tests': true },
};
export function testRunner(argv) {
  if (!Array.isArray(argv)) return null;
  const forms = [
    ['go', 'test'],
    ['node', '--test'],
    ['cargo', 'test'],
    ['python', '-m', 'pytest'],
    ['python3', '-m', 'pytest'],
    ['python', '-m', 'unittest'],
    ['python3', '-m', 'unittest'],
    ['pytest'],
  ];
  const prefix = forms.find((parts) => parts.every((part, i) => argv[i] === part));
  if (!prefix) return null;
  const family = prefix.includes('-m') ? prefix.at(-1) : prefix[0];
  const discovery = family === 'unittest' && argv[prefix.length] === 'discover';
  for (let i = prefix.length; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string' || !arg || arg.length > 500) return null;
    if (['-q', '-v', '--quiet', '--verbose'].includes(arg) || relative(arg)) continue;
    const at = arg.indexOf('=');
    const name = at < 0 ? arg : arg.slice(0, at);
    const rules = testOptions[family];
    const rule =
      discovery && ['-s', '-t'].includes(name) ? relative : Object.hasOwn(rules, name) && rules[name];
    if (rule === true && at < 0) continue;
    if (typeof rule !== 'function') return null;
    const value = at < 0 ? argv[++i] : arg.slice(at + 1);
    if (typeof value !== 'string' || value.length > 500 || !rule(value)) return null;
  }
  return prefix.join(' ');
}
export function executableName(value) {
  if (typeof value !== 'string') return '';
  if (/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value)) return value;
  if (
    path.posix.normalize(value) === value &&
    /^\/(?:usr|opt|bin|sbin|go)\/(?:[\w.+-]+\/)*[\w.+-]+$/.test(value)
  )
    return path.posix.basename(value);
  return '';
}
// Runtime selection is independent from the permission decision. Never execute the shell
// or interpret data arguments to identify a runtime. Relative project scripts stay project-owned.
export function verificationPrograms(argv, depth = 0) {
  if (!Array.isArray(argv) || !argv.length || depth > 2) return [];
  const portable = portableCommand(argv);
  if (portable) return [portable.argv[0]];
  const [exe, ...args] = argv,
    name = executableName(exe);
  if (!name) return [];
  if (name === 'env' || name === 'exec' || name === 'command') {
    let at = 0;
    while (at < args.length && (/^[A-Za-z_]\w*=/.test(args[at]) || args[at] === '--')) at++;
    return verificationPrograms(args.slice(at), depth + 1);
  }
  if (
    ['sh', 'bash', 'dash', 'zsh'].includes(name) &&
    /^-(?:c|lc|ec|euc)$/.test(args[0]) &&
    typeof args[1] === 'string'
  ) {
    const parsed = shellShape(args[1]);
    const programs = [];
    for (const step of parsed.steps ?? []) {
      if (step.wordFlags?.[0]) continue;
      programs.push(...verificationPrograms(step.words, depth + 1));
    }
    // A fixed interpreter can consume a heredoc. The body is input to that interpreter.
    const first = /^\s*(?:exec\s+)?(\/?[\w./+-]+)\s+[^;\n]*?<</.exec(args[1]);
    if (first && executableName(first[1])) return [executableName(first[1])];
    return [...new Set(programs)];
  }
  return [name];
}
