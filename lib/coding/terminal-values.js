import { locationOperand } from './terminal-language.js';
import { nativeRead } from './terminal-observations.js';

export function pathPredicate(words, dialect) {
  const [program, ...args] = words;
  if (dialect === 'sh') {
    if (program !== 'test' && program !== '[') return null;
    if (program === '[' && args.pop() !== ']') return null;
    const negate = args[0] === '!';
    if (negate) args.shift();
    const type = new Map([
      ['-e', 'any'],
      ['-d', 'directory'],
      ['-f', 'file'],
    ]).get(args[0]);
    const operand = locationOperand(args[1], false);
    return args.length === 2 && type && operand !== null
      ? { kind: 'predicate', operand, type, negate }
      : null;
  }
  if (dialect === 'cmd' || program.toLowerCase() !== 'test-path') return null;
  let operand,
    type = 'any',
    typed = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].toLowerCase();
    if (flag === '-literalpath' && operand === undefined) {
      operand = locationOperand(args[++i], true);
      if (operand === null) return null;
    } else if (flag === '-pathtype' && !typed) {
      type = new Map([
        ['leaf', 'file'],
        ['container', 'directory'],
        ['any', 'any'],
      ]).get(args[++i]?.toLowerCase());
      typed = true;
      if (!type) return null;
    } else return null;
  }
  return operand !== undefined ? { kind: 'predicate', operand, type, printBoolean: true } : null;
}

export function cmdGuard(words) {
  if (words[0]?.toLowerCase() !== 'if') return null;
  const negate = words[1]?.toLowerCase() === 'not',
    at = negate ? 2 : 1;
  if (words[at]?.toLowerCase() !== 'exist' || words.length < at + 3) return null;
  const raw = words[at + 1],
    operand = locationOperand(raw, true);
  return operand === null
    ? null
    : {
        guard: { operand, type: /[\\/]$/.test(raw) ? 'directory' : 'any', negate },
        words: words.slice(at + 2),
      };
}

// Project only scalar JSON properties. PowerShell's object stream, case-insensitive
// property lookup, and line stream are different types, even when their text looks alike.
export function powershellPipeline(steps, cwd, sourcePath) {
  if (steps.length < 2 || steps.length > 8) return null;
  const words = steps[0].words;
  if (words[0].toLowerCase() !== 'get-content') return null;
  const read = nativeRead(words),
    file = read?.[0] === 'cat' && sourcePath(cwd, read[1]);
  if (!file) return null;
  const raw = words.some((w) => w.toLowerCase() === '-raw');
  const rest = steps.slice(1).map((s) => s.words);
  if (raw) {
    if (rest.length < 2 || rest[0].length !== 1 || rest[0][0].toLowerCase() !== 'convertfrom-json')
      return null;
    const fields = [];
    for (const [name, flag, field, ...others] of rest.slice(1)) {
      if (
        !['select-object', 'select'].includes(name.toLowerCase()) ||
        flag?.toLowerCase() !== '-expandproperty' ||
        !field ||
        !/^[\w.-]{1,64}$/.test(field) ||
        others.length
      )
        return null;
      fields.push(field);
    }
    return { kind: 'json-property', file, fields };
  }
  const slices = [];
  for (const [name, flag, count, ...others] of rest) {
    if (
      !['select-object', 'select'].includes(name.toLowerCase()) ||
      !['-first', '-last'].includes(flag?.toLowerCase()) ||
      !/^(?:0|[1-9]\d?|1\d\d|200)$/.test(count ?? '') ||
      others.length
    )
      return null;
    slices.push({ first: flag.toLowerCase() === '-first', count: Number(count) });
  }
  return { kind: 'records', file, slices };
}
export function jsonProperty(text, fields) {
  let obj;
  try {
    obj = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw Error('The project file does not contain readable JSON.');
  }
  for (const field of fields) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj))
      throw Error('The selected JSON path needs an object.');
    const matches = Object.keys(obj).filter((k) => k.toLowerCase() === field.toLowerCase());
    if (matches.length !== 1) throw Error('The selected JSON property is missing or ambiguous.');
    obj = obj[matches[0]];
  }
  if (obj === null) return null;
  if (typeof obj === 'boolean') return obj ? 'True' : 'False';
  if (typeof obj === 'string' || Number.isSafeInteger(obj)) return String(obj);
  throw Error('Choose one text, Boolean, or exact integer property in the JSON file.');
}
function* records(text) {
  const breaks = /\r\n|[\n\r]/g;
  let pos = 0;
  for (let m; (m = breaks.exec(text));) {
    yield text.slice(pos, m.index);
    pos = breaks.lastIndex;
  }
  if (pos < text.length) yield text.slice(pos);
}
function* sliceRecords(input, { first, count }) {
  if (count === 0) return;
  let n = 0;
  if (first) {
    for (const line of input) {
      yield line;
      if (++n === count) return;
    }
  } else {
    const ring = [];
    for (const line of input) ring[n++ % count] = line;
    for (let i = Math.max(0, n - count); i < n; i++) yield ring[i % count];
  }
}
export function selectedRecords(text, slices) {
  let input = records(text.replace(/^\uFEFF/, ''));
  for (const slice of slices) input = sliceRecords(input, slice);
  return Array.from(input, (line) => line + '\n').join('');
}
