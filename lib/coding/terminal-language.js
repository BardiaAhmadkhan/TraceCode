import { projectPath } from './project-path.js';
import { nativeRead } from './terminal-observations.js';

const posixShells = new Set([
  'sh',
  '/bin/sh',
  'dash',
  '/bin/dash',
  'bash',
  '/bin/bash',
  '/usr/bin/bash',
  'zsh',
  '/bin/zsh',
  '/usr/bin/zsh',
]);
export function shellInvocation(argv) {
  if (!Array.isArray(argv) || !argv.length || argv.some((w) => typeof w !== 'string')) return null;
  if (posixShells.has(argv[0]) && argv.length === 3 && argv[1] === '-c')
    return { dialect: 'sh', text: argv[2] };
  const name = argv[0].toLowerCase().replace(/\.exe$/, '');
  if (
    name === 'cmd' &&
    argv.length === 4 &&
    argv[1].toLowerCase() === '/d' &&
    argv[2].toLowerCase() === '/c'
  )
    return { dialect: 'cmd', text: argv[3] };
  if (name !== 'pwsh' && name !== 'powershell') return null;
  let i = 1;
  while (['-noprofile', '-noninteractive', '-nologo'].includes(argv[i]?.toLowerCase())) i++;
  if (argv.length !== i + 2 || !['-command', '-c'].includes(argv[i].toLowerCase())) return null;
  return { dialect: name, text: argv[i + 1] };
}

// This entirely consumed language has no variable expansion, command substitution,
// environment assignments, background jobs, or user-defined functions.
export function windowsList(text, dialect) {
  const cmd = dialect === 'cmd',
    steps = [];
  if (!text.trim() || text.includes('\0')) return null;
  let i = 0,
    join = '',
    words = [],
    atLine = 1,
    start = 1;
  function finish() {
    if (!words.length || steps.length >= 24) return false;
    steps.push({ words, join, line: start });
    words = [];
    return true;
  }
  while (i < text.length) {
    const c = text[i],
      next = text[i + 1];
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === '\r' || c === '\n') {
      if (cmd || (c === '\r' && next !== '\n')) return null;
      if (words.length) {
        if (!finish()) return null;
        join = ';';
      }
      i += c === '\r' ? 2 : 1;
      atLine++;
      continue;
    }
    if (c === ';' || c === '&' || c === '|') {
      let op = c;
      if (c !== ';' && next === c) {
        op += c;
        i++;
      }
      if (
        cmd
          ? op === ';' || op === '|'
          : op === '&' || ((op === '&&' || op === '||') && dialect !== 'pwsh')
      )
        return null;
      if (!finish()) return null;
      join = op === '&' ? ';' : op;
      i++;
      continue;
    }
    if (words.length >= 48) return null;
    if (!words.length) start = atLine;
    let value = '';
    if (c === '"' || (!cmd && c === "'")) {
      const quote = c;
      i++;
      let closed = false;
      while (i < text.length) {
        const ch = text[i++];
        if (ch === quote) {
          if (!cmd && quote === "'" && text[i] === "'") {
            value += "'";
            i++;
            continue;
          }
          closed = true;
          break;
        }
        if (
          /[\r\n\x00-\x1f]/.test(ch) ||
          (cmd && /[%!^]/.test(ch)) ||
          (!cmd && quote === '"' && /[$\x60]/.test(ch))
        )
          return null;
        value += ch;
      }
      if (!closed || (i < text.length && !/[ \t\r\n;&|]/.test(text[i]))) return null;
    } else {
      const from = i;
      while (i < text.length && /[a-zA-Z0-9_./\\:@,+-]/.test(text[i])) i++;
      if (i === from || (i < text.length && !/[ \t\r\n;&|]/.test(text[i]))) return null;
      value = text.slice(from, i);
      // PowerShell interprets a leading @ as splatting. cmd expands % even in quotes.
      if (!cmd && value.startsWith('@')) return null;
    }
    words.push(value);
  }
  if (words.length) {
    if (!finish()) return null;
  } else if (!steps.length || join !== ';') return null;
  return steps;
}

export const runsAfter = (join, ok) => (join !== '&&' || ok) && (join !== '||' || !ok);

export function locationOperand(raw, windows) {
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw.startsWith('-') ||
    /^[~\\/]|[:\x00-\x1f*?\[\]$%\x60!^]/.test(raw)
  )
    return null;
  const normalized = (windows ? raw.replaceAll('\\', '/') : raw).replace(/\/$/, '');
  if (!normalized || normalized.includes('\\')) return null;
  const parts = normalized.split('/');
  let names = false;
  for (const s of parts) {
    if (s === '.') continue;
    if (s === '..') {
      if (names) return null;
      continue;
    }
    try {
      projectPath(s);
    } catch {
      return null;
    }
    names = true;
  }
  return normalized;
}
export function directoryAt(cwd, operand) {
  if (cwd === null || operand === null) return null;
  const parts = cwd ? cwd.split('/') : [];
  for (const s of operand.split('/')) {
    if (s === '.') continue;
    if (s === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(s);
  }
  const dir = parts.join('/');
  try {
    return dir ? projectPath(dir) : '';
  } catch {
    return null;
  }
}

export function locationInstruction(words, dialect) {
  const [raw, ...args] = words;
  if (typeof raw !== 'string') return null;
  const name = dialect === 'sh' ? raw : raw.toLowerCase();
  let action,
    operand,
    stop = false;
  if (dialect === 'sh') {
    if (name !== 'cd') return null;
    const a = args[0] === '--' ? args.slice(1) : args;
    if (a.length !== 1) return null;
    action = 'enter';
    operand = a[0];
  } else if (dialect === 'cmd') {
    if (!['cd', 'chdir', 'pushd', 'popd'].includes(name)) return null;
    action = name === 'pushd' ? 'push' : name === 'popd' ? 'pop' : 'enter';
    const a = action === 'enter' && args[0]?.toLowerCase() === '/d' ? args.slice(1) : args;
    if (a.length !== (action === 'pop' ? 0 : 1)) return null;
    operand = a[0];
  } else {
    if (!['cd', 'sl', 'set-location', 'pushd', 'push-location', 'popd', 'pop-location'].includes(name))
      return null;
    action = name.startsWith('push') ? 'push' : name.startsWith('pop') ? 'pop' : 'enter';
    for (let i = 0; i < args.length; i++) {
      const flag = args[i].toLowerCase();
      if (flag === '-erroraction' && !stop && args[i + 1]?.toLowerCase() === 'stop') {
        stop = true;
        i++;
        continue;
      }
      if (action === 'pop' || operand !== undefined) return null;
      if (flag === '-literalpath' || flag === '-path') {
        if (++i === args.length) return null;
      }
      operand = args[i];
    }
    if (action !== 'pop' && operand === undefined) return null;
  }
  const value = action === 'pop' ? null : locationOperand(operand, dialect !== 'sh');
  return action === 'pop' || value !== null
    ? { kind: 'location', action, operand: value, stop, dialect }
    : null;
}
export function moveLocation(state, op) {
  if (op.action === 'pop') {
    if (!state.stack.length) return null;
    return { cwd: state.stack.at(-1), stack: state.stack.slice(0, -1) };
  }
  const cwd = directoryAt(state.cwd, op.operand);
  if (cwd === null) return null;
  return { cwd, stack: op.action === 'push' ? [...state.stack, state.cwd] : state.stack };
}

export function windowsObservation(words, dialect) {
  const name = words[0].toLowerCase();
  if (dialect === 'cmd') {
    if ((name === 'cd' || name === 'chdir') && words.length === 1) return ['pwd'];
    return (
      nativeRead(['cmd', '/d', '/c', ...words]) ??
      (name === 'npm' || name === 'npm.cmd' ? ['npm', ...words.slice(1)] : null)
    );
  }
  return (
    nativeRead(words) ?? (name === 'npm' || name === 'npm.cmd' ? ['npm', ...words.slice(1)] : null)
  );
}

export function posixList(text) {
  const parts =
    String(text)
      .trim()
      .match(
        /'[^'\r\n]*'|"[^"$\x60\\\r\n]*"|(?:2>|1?>)\/dev\/null|&&|\|\||;|\r?\n|[ \t]+|(?:[A-Za-z0-9_+./@:,=-]+|\[|\])|./gs,
      ) ?? [];
  let words = [],
    join = '',
    separated = true,
    discard = false,
    redirected = false,
    quietErrors = false;
  const steps = [];
  for (const part of parts) {
    if (/^[ \t]+$/.test(part)) {
      separated = true;
      continue;
    }
    if ([';', '&&', '||', '|', '\n', '\r\n'].includes(part)) {
      if (!words.length) {
        if (part === '\n' || part === '\r\n') continue;
        return null;
      }
      steps.push({ join, words, discard, redirected, quietErrors });
      words = [];
      join = part;
      separated = true;
      discard = redirected = quietErrors = false;
      continue;
    }
    if (/^(?:2>|1?>)\/dev\/null$/.test(part)) {
      if (!words.length) return null;
      redirected = true;
      quietErrors ||= part.startsWith('2');
      discard ||= !part.startsWith('2');
      continue;
    }
    if (
      redirected ||
      !separated ||
      !/^(?:(?:[A-Za-z0-9_+./@:,=-]+|\[|\])|'[^'\r\n]*'|"[^"$\x60\\\r\n]*")$/.test(part)
    )
      return null;
    words.push(/^['"]/.test(part) ? part.slice(1, -1) : part);
    separated = false;
    if (words.length > 48 || steps.length > 24) return null;
  }
  if (words.length) steps.push({ join, words, discard, redirected, quietErrors });
  else if (['|', '||', '&&'].includes(join)) return null;
  return steps;
}

export function literalList(text, dialect) {
  return dialect === 'sh' ? posixList(text) : windowsList(text, dialect);
}

export function compiledShell(argv) {
  const shell = shellInvocation(argv);
  return shell ? { ...shell, steps: literalList(shell.text, shell.dialect) } : null;
}

// File review consumes complete source lines and stops at an opaque block.
// In particular a line of prose in a PowerShell here-string is never a command.
export function windowsScriptSteps(text, dialect) {
  const steps = [];
  let incomplete = false,
    row = 0;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    row++;
    const cmd = dialect === 'cmd',
      s = cmd ? line.trim().replace(/^@/, '') : line.trim();
    if (!s || (cmd ? /^(?:rem(?:\s|$)|::|echo\s+off$)/i : /^#/).test(s)) continue;
    if ((cmd && /^exit\s+\/b(?:\s+\d+)?$/i.test(s)) || (!cmd && /^return\s*;?$/i.test(s))) break;
    if (
      (cmd &&
        (/^[:(]|^(?:goto|for|setlocal|endlocal|else)\b/i.test(s) ||
          (/^if\b/i.test(s) && !/^if\s+(?:not\s+)?exist\s+/i.test(s)))) ||
      (!cmd && /^(?:function|param|try|catch|if|else|while|foreach|for|switch|do|class)\b/i.test(s))
    ) {
      incomplete = true;
      break;
    }
    let parsed = windowsList(s, dialect);
    if (!parsed) {
      const redirect = /^(.+?)\s*>>?\s*("[^"\r\n]+"|[\w./\\-]+)\s*$/.exec(s);
      const base = redirect && windowsList(redirect[1], dialect),
        target = redirect && windowsList('type ' + redirect[2], dialect);
      if (base?.length && target?.length === 1 && target[0].words.length === 2) {
        parsed = base;
        parsed.at(-1).outputs = [{ target: target[0].words[1], dynamic: false }];
      }
    }
    if (!parsed || steps.length + parsed.length > 48) {
      incomplete = true;
      break;
    }
    for (const item of parsed) steps.push({ ...item, join: item.join || ';', line: row });
  }
  return { steps, known: steps.length, unsupported: incomplete, uncertain: incomplete };
}
