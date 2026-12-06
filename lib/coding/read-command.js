import { textPipeline, inspectPipeline } from './text-inspection.js';
import { localSource } from './project-path.js';
import {
  compiledShell,
  locationInstruction,
  moveLocation,
  directoryAt,
  windowsObservation,
  runsAfter,
} from './terminal-language.js';
import {
  pathPredicate,
  cmdGuard,
  powershellPipeline,
  jsonProperty,
  selectedRecords,
} from './terminal-values.js';
import { nativeRead, packageFields, inspectPackageFields } from './terminal-observations.js';

export const toolName = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(v);
function operation(words, cwd) {
  const [program, ...args] = words;
  if (
    program === 'tracecode' &&
    (args.length === 1 || (args.length === 2 && args[1] === '--json')) &&
    args[0] === 'plan'
  )
    return { kind: 'launch-plan' };
  if (program === 'npm' || program === 'npm.cmd') {
    const keys = packageFields(args);
    if (keys) return { kind: 'package-fields', keys, file: localSource(cwd, 'package.json') };
  }
  if ((program === 'true' || program === 'false') && !args.length) return { kind: program };
  if (program === 'pwd' && !args.length) return { kind: 'pwd' };
  if (program === 'echo' && args.every((s) => !s.startsWith('-') && !s.includes('\\')))
    return { kind: 'echo', value: args.join(' ') };
  if (
    (program === 'node' || program === 'nodejs') &&
    args.length === 1 &&
    ['-v', '--version'].includes(args[0])
  )
    return { kind: 'node-version', names: [program] };
  if (
    program === 'node' &&
    args.length === 2 &&
    ['-p', '--print', '-e', '--eval'].includes(args[0]) &&
    (['-p', '--print'].includes(args[0])
      ? /^\s*process\.version\s*;?\s*$/.test(args[1])
      : /^\s*console\.log\(process\.version\);?\s*$/.test(args[1]))
  )
    return { kind: 'node-version', names: ['node'] };
  if (['python', 'python3'].includes(program) && args.length === 2 && args[0] === '-c') {
    const lookup =
      /^\s*import shutil\s*[;\n]\s*print\(\s*shutil\.which\(\s*(["'])([A-Za-z0-9][A-Za-z0-9._+-]{0,63})\1\s*\)\s*\)\s*;?\s*$/.exec(
        args[1],
      );
    if (lookup) return { kind: 'python-lookup', names: [program, lookup[2]] };
  }
  const lookup = program === 'which' || (program === 'command' && args[0] === '-v');
  if (lookup) {
    const names = program === 'command' || args[0] === '-a' ? args.slice(1) : args;
    if (names.length && names.length <= 24 && names.every(toolName))
      return { kind: 'lookup', names, all: program === 'which' && args[0] === '-a', command: program };
  }
  if (program === 'ls') {
    const operands = args[0] === '-1' ? args.slice(1) : args;
    if (operands.length > 1) return null;
    const dir =
      !operands.length || ['.', './'].includes(operands[0])
        ? cwd
        : localSource(cwd, operands[0].replace(/\/$/, ''));
    return dir == null ? null : { kind: 'list', dir };
  }
  if (['cat', 'head', 'tail'].includes(program)) {
    let operands = args;
    let lines = 10;
    if (program !== 'cat' && args[0] === '-n') {
      if (!/^(?:[1-9]\d?|1\d\d|200)$/.test(args[1] ?? '')) return null;
      lines = Number(args[1]);
      operands = args.slice(2);
    }
    if (operands[0] === '--') operands = operands.slice(1);
    const files = operands.map((v) => localSource(cwd, v));
    if (files.length && files.length <= 6 && files.every(Boolean))
      return { kind: program, files, lines };
  }
  return null;
}

// A separate, fully consumed grammar for observations. The more permissive shell
// parser used to explain risks is never used as authority to execute anything.
export function validCommand(argv) {
  return (
    Array.isArray(argv) &&
    argv.length > 0 &&
    argv.length <= 96 &&
    argv.every((w) => typeof w === 'string' && !w.includes('\0') && w.length <= 8192) &&
    !!argv[0].trim() &&
    Buffer.byteLength(argv.join(' ')) <= 24000
  );
}
export function readPlan(argv, cwd = '', shell) {
  if (!validCommand(argv)) return null;
  if (shell === undefined) shell = compiledShell(argv);
  const dialect = shell?.dialect ?? 'sh';
  let steps = shell?.steps ?? [{ join: '', words: shell ? argv : (nativeRead(argv) ?? argv) }];
  if (shell) {
    const text = shell.text.trim();
    const loop =
      dialect === 'sh' &&
      /^for ([A-Za-z_]\w*) in ([A-Za-z0-9._+ -]+);\s*do\s+command -v "\$\1"( \|\| true)?;\s*done$/.exec(
        text,
      );
    if (loop) {
      const names = loop[2].trim().split(/ +/);
      if (names.length > 24 || !names.every(toolName)) return null;
      steps = names.flatMap((n) => [
        { join: ';', words: ['command', '-v', n] },
        ...(loop[3] ? [{ join: '||', words: ['true'] }] : []),
      ]);
    } else steps = shell.steps;
  } else if (argv[0].toLowerCase() === 'test-path') {
    const pred = pathPredicate(argv, 'pwsh');
    return pred ? [{ join: '', ...pred }] : null;
  }
  if (!steps?.length) return null;
  const scoped = Boolean(
    shell &&
    steps.some(
      (s) =>
        locationInstruction(s.words, dialect) ||
        (dialect === 'cmd' && locationInstruction(cmdGuard(s.words)?.words ?? s.words, dialect)),
    ),
  );
  const binding = scoped ? '' : cwd,
    plan = [];
  for (let i = 0; i < steps.length;) {
    const first = i++;
    while (i < steps.length && steps[i].join === '|') i++;
    const group = steps.slice(first, i),
      { join } = group[0],
      discard = group.at(-1).discard;
    let words = group[0].words,
      guard;
    if (shell && dialect === 'cmd') {
      const conditional = cmdGuard(words);
      if (conditional) {
        guard = conditional.guard;
        words = conditional.words;
      }
    }
    let op;
    if (group.length === 1) {
      op = (shell && locationInstruction(words, dialect)) || pathPredicate(words, dialect);
      if (!op) {
        const translated = shell && dialect !== 'sh' ? windowsObservation(words, dialect) : words;
        if (translated) op = operation(translated, binding);
      }
    }
    if (!op) {
      if (dialect === 'sh') op = textPipeline(group, binding);
      else if (dialect !== 'cmd') op = powershellPipeline(group, binding, localSource);
    }
    if (!op) return null;
    plan.push({
      join,
      ...op,
      ...(scoped && { relative: true }),
      ...(guard && { guard }),
      ...(shell && steps.length > 1 && { recoverMissing: true }),
      ...(group[0].quietErrors && { quietErrors: true }),
      ...(discard && { discard: true }),
    });
  }
  return plan;
}

function boundOperation(op, cwd) {
  if (!op.relative || !cwd) return op;
  const bind = (file) => {
    if (file === '') return cwd;
    const result = localSource(cwd, file);
    if (!result) throw Error('This operation leaves the protected project.');
    return result;
  };
  if (op.file) return { ...op, file: bind(op.file) };
  if (op.files) return { ...op, files: op.files.map(bind) };
  if (op.kind === 'list') return { ...op, dir: bind(op.dir) };
  if (op.stages)
    return { ...op, stages: op.stages.map((s) => (s.file ? { ...s, file: bind(s.file) } : s)) };
  return op;
}

export async function answerReadPlan(plan, { cwd, list, read, inspect, runtime, pathType, signal }) {
  const sources = new Map(),
    touched = new Set();
  let inputBytes = 0;
  function source(file) {
    if (sources.has(file)) return sources.get(file);
    touched.add(file);
    if (touched.size > 8) throw Error('Inspect up to eight project files at a time.');
    const raw = read(file, 4 * 1024 * 1024 - inputBytes),
      text = typeof raw === 'string' ? raw : raw.text;
    inputBytes += typeof raw === 'string' ? Buffer.byteLength(text) : raw.size;
    if (inputBytes > 4 * 1024 * 1024) throw Error('The inspection input exceeds the four MiB budget.');
    sources.set(file, text);
    return text;
  }
  const output = [],
    diagnostics = [];
  let location = { cwd: cwd ?? '', stack: [] };
  async function predicate(op) {
    const file = directoryAt(location.cwd, op.operand);
    if (file === null) throw Error('The path leaves the protected project.');
    const actual = await pathType(file);
    return (op.type === 'any' ? actual !== 'missing' : actual === op.type) !== Boolean(op.negate);
  }
  let remaining = 16000,
    code = 0,
    inventory;
  for (const instruction of plan) {
    signal?.throwIfAborted();
    if (!runsAfter(instruction.join, code === 0)) continue;
    if (instruction.guard && !(await predicate(instruction.guard))) continue;
    const op = boundOperation(instruction, location.cwd);
    code = 0;
    let value = '';
    function input(file) {
      try {
        return source(file);
      } catch (error) {
        if (!op.recoverMissing || !['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        code = 1;
        if (!op.quietErrors) diagnostics.push('A referenced project file is unavailable.');
        return null;
      }
    }
    if (op.kind === 'location') {
      const next = moveLocation(location, op);
      if (!next && op.action !== 'pop') throw Error('The folder leaves the protected project.');
      const ok = next && (await pathType(next.cwd)) === 'directory';
      if (ok) location = next;
      else if (!(op.action === 'pop' && op.dialect !== 'cmd')) {
        code = 1;
        diagnostics.push('The selected project folder is unavailable.');
        if (op.stop) break;
      }
    }
    if (op.kind === 'false') code = 1;
    if (op.kind === 'predicate') {
      const yes = await predicate(op);
      if (op.printBoolean) value = yes ? 'True\n' : 'False\n';
      else code = yes ? 0 : 1;
    }
    if (op.kind === 'json-property') {
      const raw = input(op.file);
      if (raw !== null) {
        const v = jsonProperty(raw, op.fields);
        if (v !== null) value = v + '\n';
      }
    }
    if (op.kind === 'records') {
      const raw = input(op.file);
      if (raw !== null) value = selectedRecords(raw, op.slices);
    }
    if (op.kind === 'launch-plan') value = JSON.stringify(await runtime(), null, 2);
    if (op.kind === 'package-fields') {
      const raw = input(op.file);
      if (raw !== null) value = inspectPackageFields(raw, op.keys) + (op.recoverMissing ? '\n' : '');
    }
    if (op.kind === 'pipeline') {
      const raw = input(op.stages[0].file);
      const result = inspectPipeline(op, () => raw ?? '', remaining, raw === null);
      value = result.output;
      code = result.exitCode;
    }
    if (op.kind === 'echo') value = op.value;
    if (op.kind === 'pwd') value = '/work' + (location.cwd ? '/' + location.cwd : '');
    if (op.kind === 'list') value = (await list(op.dir)).join('\n');
    if (['cat', 'head', 'tail'].includes(op.kind)) {
      const parts = op.files.map((file) => {
        const text = input(file);
        if (text === null) return '';
        if (op.kind === 'cat') return text;
        let at = op.kind === 'head' ? 0 : text.length;
        for (let i = 0; i < op.lines; i++) {
          if (op.kind === 'head') {
            const end = text.indexOf('\n', at);
            if (end < 0) return text;
            at = end + 1;
          } else {
            const end = at - 1 - (text[at - 1] === '\n' ? 1 : 0);
            if (end < 0) return text;
            const start = text.lastIndexOf('\n', end);
            if (start < 0) return text;
            at = start + 1;
          }
        }
        return op.kind === 'head' ? text.slice(0, at) : text.slice(at);
      });
      value = parts.join('');
    }
    if (op.names) {
      inventory ??= await inspect([...new Set(plan.flatMap((s) => s.names ?? []))]);
      const found = op.names.map((n) => inventory.tools.find((t) => t.name === n));
      if (found.some((t) => !t)) throw Error('The tool inventory is incomplete.');
      if (op.kind === 'python-lookup') {
        if (found[0].paths.length) value = found[1].paths[0] ?? 'None';
        else {
          code = 127;
          value =
            found[0].name +
            ' is unavailable. Tool inventory for ' +
            found[1].name +
            ' — ' +
            (found[1].paths[0] ?? 'no executable found');
        }
      } else if (op.kind === 'node-version') {
        if (!found[0].paths.length) code = 127;
        else if (!inventory.nodeVersion)
          throw Error(
            'This image exposes executable metadata only. Its Node version needs a separate checked command.',
          );
        else value = inventory.nodeVersion;
      } else {
        const paths = found.flatMap((t) => (op.all ? t.paths : t.paths.slice(0, 1)));
        code = (
          op.command === 'which' ? found.some((t) => !t.paths.length) : !found.at(-1).paths.length
        )
          ? 1
          : 0;
        value = paths.join('\n');
      }
    }
    if (
      op.kind === 'echo' ||
      op.kind === 'pwd' ||
      (value && ['list', 'lookup', 'node-version', 'python-lookup'].includes(op.kind))
    )
      value += '\n';
    if (value && !op.discard) {
      remaining -= Buffer.byteLength(value);
      if (remaining < 0)
        throw Error('The result exceeds the conversation limit. Read a smaller range.');
      output.push(value);
    }
  }
  return {
    status: code ? 'failed' : 'completed',
    exitCode: code,
    output: output.join('').replace(/\n$/, ''),
    workingCopy: 'read-only',
    ...(diagnostics.length && { diagnostics: [...new Set(diagnostics)] }),
  };
}
