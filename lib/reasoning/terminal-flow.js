import { directoryAt, locationInstruction, runsAfter } from '../coding/terminal-language.js';

import { cmdGuard } from '../coding/terminal-values.js';

// A state preserves the correlation between exit status, current directory and
// saved locations. Widen each status partition separately when alternatives grow.
// This analyzes possible effects only. It has no callback for command execution.
const stateLimit = 12,
  stackLimit = 8;
function compact(states, limit) {
  const unique = new Map(states.map((s) => [JSON.stringify([s.ok, s.cwd, s.stack]), s]));
  if (unique.size <= stateLimit) return [...unique.values()];
  limit('Several possible working folders exceed the inspection limit.');
  const result = [];
  for (const ok of [true, false]) {
    const group = [...unique.values()].filter((s) => s.ok === ok);
    if (!group.length) continue;
    const first = group[0];
    result.push({
      ok,
      cwd: group.every((s) => s.cwd === first.cwd) ? first.cwd : null,
      stack: group.every((s) => JSON.stringify(s.stack) === JSON.stringify(first.stack))
        ? first.stack
        : null,
    });
  }
  return result;
}
function outcomes(step, dialect, state) {
  let words = step.words;
  if (dialect === 'cmd') {
    const guarded = cmdGuard(words);
    if (guarded) return [state, ...outcomes({ ...step, words: guarded.words }, dialect, state)];
  }
  if (dialect === 'sh') {
    let at = 0;
    while (at < words.length && /^[A-Za-z_]\w*=/.test(words[at])) at++;
    words = words.slice(at);
  }
  const name = dialect === 'sh' ? words[0] : words[0]?.toLowerCase();
  const op = !step.wordFlags?.some(Boolean) && locationInstruction(words, dialect);
  if (op) {
    if (op.action === 'pop') {
      if (state.stack === null)
        return [{ ok: true, cwd: null, stack: null }, ...(!op.stop ? [{ ...state, ok: false }] : [])];
      if (!state.stack.length) return [{ ...state, ok: dialect !== 'cmd' }];
      return [
        { ok: true, cwd: state.stack.at(-1), stack: state.stack.slice(0, -1) },
        ...(!op.stop ? [{ ...state, ok: false }] : []),
      ];
    }
    const cwd = directoryAt(state.cwd, op.operand);
    const stack =
      op.action !== 'push'
        ? state.stack
        : state.stack === null || state.stack.length >= stackLimit
          ? null
          : [...state.stack, state.cwd];
    return [{ ok: true, cwd, stack }, ...(!op.stop ? [{ ...state, ok: false }] : [])];
  }
  const dynamic =
    step.wordFlags?.[0] ||
    [
      'cd',
      'chdir',
      'sl',
      'set-location',
      'pushd',
      'popd',
      'push-location',
      'pop-location',
      '.',
      'source',
      'eval',
      'call',
    ].includes(name) ||
    (dialect === 'cmd' && /\.(?:cmd|bat)$/i.test(name ?? ''));
  if (dynamic)
    return [
      { ok: true, cwd: null, stack: null },
      { ok: false, cwd: null, stack: null },
    ];
  if (dialect === 'sh' && words.length === 1 && ['true', 'false', ':'].includes(name))
    return [{ ...state, ok: name !== 'false' }];
  return [
    { ...state, ok: true },
    { ...state, ok: false },
  ];
}
export function terminalFlow(steps, dialect, cwd, inspect, limit = () => {}) {
  let states = [{ ok: true, cwd, stack: [] }];
  for (let i = 0; i < steps.length;) {
    const start = i++;
    while (i < steps.length && steps[i].join === '|') i++;
    const group = steps.slice(start, i);
    const join = group[0].join,
      active = states.filter((s) => runsAfter(join, s.ok));
    if (!active.length) continue;
    const dirs = [...new Set(active.map((s) => s.cwd))];
    for (const step of group) {
      const guarded = dialect === 'cmd' && cmdGuard(step.words);
      inspect(guarded ? { ...step, words: guarded.words, guard: guarded.guard } : step, dirs);
    }
    const rest = states.filter((s) => !runsAfter(join, s.ok));
    const pipeline = group.length > 1,
      asynchronous = dialect === 'sh' && steps[i]?.join === '&';
    for (const state of active) {
      if (asynchronous) {
        rest.push({ ...state, ok: true });
        continue;
      }
      const last = group.at(-1);
      rest.push(...outcomes(last, dialect, state));
      // Shells may run a pipeline's last builtin in a child process. Its
      // working directory can then differ from the parent after the pipeline.
      if (pipeline) rest.push({ ...state, ok: true }, { ...state, ok: false });
    }
    states = compact(rest, limit);
  }
  return states;
}
