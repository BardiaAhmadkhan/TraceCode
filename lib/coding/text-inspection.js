import { localSource } from './project-path.js';

function limitArg(value) {
  return /^(?:0|[1-9]\d?|1\d\d|200)$/.test(value ?? '') ? Number(value) : null;
}
function stage(words, cwd, input) {
  const [name, ...args] = words;
  let kind = name,
    count = 10,
    number = false,
    quiet = false,
    tally = false,
    fixed = false,
    pattern;
  let i = 0;
  if (name === 'grep' || name === 'rg') {
    kind = 'match';
    while (i < args.length) {
      const a = args[i];
      if (a === '--') {
        i++;
        break;
      }
      if (a === '-e') {
        pattern = args[++i];
        i++;
        break;
      }
      if (!a.startsWith('-')) break;
      const flags =
        { '--fixed-strings': 'F', '--line-number': 'n', '--count': 'c', '--quiet': 'q' }[a] ??
        (/^-[Fncq]+$/.test(a) ? a.slice(1) : null);
      if (!flags) return null;
      fixed ||= flags.includes('F');
      number ||= flags.includes('n');
      tally ||= flags.includes('c');
      quiet ||= flags.includes('q');
      i++;
    }
    pattern ??= args[i++];
    if (
      !fixed ||
      typeof pattern !== 'string' ||
      !pattern.length ||
      pattern.length > 256 ||
      /[\r\n\0]/.test(pattern) ||
      [number, tally, quiet].filter(Boolean).length > 1
    )
      return null;
  } else if (name === 'wc') {
    if (args[i++] !== '-l') return null;
    kind = 'count';
  } else if (name === 'head' || name === 'tail') {
    if (args[i] === '-n') {
      count = limitArg(args[i + 1]);
      i += 2;
    } else if (args[i]?.startsWith('-n')) count = limitArg(args[i++].slice(2));
    if (count === null) return null;
  } else if (name !== 'cat') return null;
  if (args[i] === '--') i++;
  const operands = args.slice(i);
  if (operands.length !== (input ? 0 : 1)) return null;
  const file = input ? undefined : localSource(cwd, operands[0]);
  if (!input && !file) return null;
  return {
    kind,
    ...(!input && { file, operand: operands[0] }),
    ...(['head', 'tail'].includes(kind) && { count }),
    ...(kind === 'match' && { name, pattern, number, tally, quiet }),
  };
}
export function textPipeline(steps, cwd) {
  if (!steps.length || steps.length > 8) return null;
  const stages = [];
  for (const [i, s] of steps.entries()) {
    if (i < steps.length - 1 && s.discard) return null;
    const op = stage(s.words, cwd, i > 0);
    if (!op) return null;
    stages.push(op);
  }
  return { kind: 'pipeline', stages };
}
function* records(text) {
  let from = 0;
  while (from < text.length) {
    const n = text.indexOf('\n', from);
    if (n < 0) {
      yield text.slice(from);
      return;
    }
    yield text.slice(from, n + 1);
    from = n + 1;
  }
}
function* transform(op, input, status) {
  if (op.kind === 'cat') {
    yield* input;
    return;
  }
  if (op.kind === 'head') {
    if (!op.count) return;
    let n = 0;
    for (const line of input) {
      yield line;
      if (++n === op.count) return;
    }
    return;
  }
  if (op.kind === 'tail') {
    if (!op.count) return;
    const ring = [];
    let n = 0;
    for (const line of input) ring[n++ % op.count] = line;
    for (let i = Math.max(0, n - op.count); i < n; i++) yield ring[i % op.count];
    return;
  }
  if (op.kind === 'count') {
    let n = 0;
    for (const line of input) if (line.endsWith('\n')) n++;
    yield String(n) + (op.operand ? ' ' + op.operand : '') + '\n';
    return;
  }
  let matched = 0,
    number = 0;
  for (const line of input) {
    number++;
    if (!line.includes(op.pattern)) continue;
    matched++;
    if (op.quiet) return;
    if (!op.tally) yield (op.number ? number + ':' : '') + (line.endsWith('\n') ? line : line + '\n');
  }
  status.code = matched ? 0 : 1;
  if (op.tally && (matched || op.name === 'grep')) yield matched + '\n';
}
export function inspectPipeline(plan, read, limit, missing = false) {
  let data = records(read(plan.stages[0].file)),
    last;
  for (const [i, stage] of plan.stages.entries()) {
    if (missing && i === 0) {
      data = [];
      last = { code: stage.kind === 'match' ? 2 : 1 };
      continue;
    }
    last = { code: 0 };
    data = transform(stage, data, last);
  }
  const parts = [];
  let bytes = 0;
  for (const line of data) {
    if (!plan.discard) {
      bytes += Buffer.byteLength(line);
      if (bytes > limit + 1)
        throw Error('The result exceeds the conversation limit. Read a smaller range.');
      parts.push(line);
    }
  }
  return { output: parts.join(''), exitCode: last.code };
}
