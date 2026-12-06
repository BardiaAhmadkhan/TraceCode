import { authCandidate } from './auth-policy.js';
import { pythonAuth } from './auth-python.js';
import { parser } from '@lezer/python';
export function pythonFlows(text, file = 'source.py') {
  const tree = parser.parse(text),
    findings = [],
    starts = [0];
  let nodes = 0,
    partial = false,
    syntaxIncomplete = false;
  for (const m of text.matchAll(/\r\n|[\r\n]/g)) starts.push(m.index + m[0].length);
  const value = (n) => (n ? text.slice(n.from, n.to) : '');
  const children = (n) => {
    const out = [];
    for (let child = n.firstChild; child; child = child.nextSibling) out.push(child);
    return out;
  };
  function line(at) {
    let lo = 0,
      hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  function chain(n, depth = 0) {
    if (!n || depth > 10) return '';
    if (n.name === 'VariableName') return value(n);
    if (n.name === 'MemberExpression' && n.lastChild?.name === 'PropertyName')
      return chain(n.firstChild, depth + 1) + '.' + value(n.lastChild);
    return '';
  }
  function origin(n, vars, depth = 0) {
    if (!n || depth > 32) return 0;
    if (n.name === 'VariableName') return vars.get(value(n)) ?? 0;
    if (n.name === 'MemberExpression') {
      if (/^(?:request|req)\.(?:args|form|values|GET|POST|data|query_params)(?:\.|$)/.test(chain(n)))
        return line(n.from) + 1;
      return origin(n.firstChild, vars, depth + 1);
    }
    if (n.name === 'CallExpression') {
      const method = chain(n.firstChild);
      if (/^(?:request|req)\.(?:get_json|json)$/.test(method)) return line(n.from) + 1;
      if (method.endsWith('.get')) return origin(n.firstChild.firstChild, vars, depth + 1);
      return 0;
    }
    if (
      [
        'FormatString',
        'FormatReplacement',
        'BinaryExpression',
        'ParenthesizedExpression',
        'ConditionalExpression',
      ].includes(n.name)
    ) {
      for (const child of children(n)) {
        const id = origin(child, vars, depth + 1);
        if (id) return id;
      }
    }
    return 0;
  }
  function add(rule, n, sourceLine) {
    const i = line(n.from);
    findings.push({
      rule,
      line: i + 1,
      column: n.from - starts[i] + 1,
      ...(sourceLine && { sourceLine }),
    });
  }
  function visit(n, vars, depth = 0) {
    if (n.type.isError) syntaxIncomplete = true;
    if (++nodes > 45000 || depth > 150) {
      partial = true;
      return;
    }
    if (n.name === 'FunctionDefinition' || n.name === 'ClassDefinition') {
      const local = new Map(vars);
      for (const v of n.getChild('ParamList')?.getChildren('VariableName') ?? [])
        local.delete(value(v));
      const body = n.getChild('Body');
      if (body) visit(body, local, depth + 1);
      return;
    }
    if (n.name === 'IfStatement') {
      const branches = n.getChildren('Body').map((body) => {
        const env = new Map(vars);
        visit(body, env, depth + 1);
        return env;
      });
      if (!n.getChild('else')) branches.push(new Map(vars));
      for (const env of branches)
        for (const k of env.keys()) vars.set(k, branches.map((b) => b.get(k)).find(Boolean) ?? 0);
      return;
    }
    if (n.name === 'AssignStatement' && n.firstChild?.name === 'VariableName')
      vars.set(value(n.firstChild), origin(n.lastChild, vars));
    if (n.name === 'CallExpression') {
      const method = chain(n.firstChild),
        args = n.getChild('ArgList');
      if (args) {
        const params = children(args);
        if (/(?:^|\.)(?:db|conn(?:ection)?|cursor|session)\.(?:execute|executemany)$/.test(method)) {
          const sourceLine = origin(params[1], vars);
          if (sourceLine) add('sql-input', n.firstChild, sourceLine);
        }
        if (
          /^(?:httpx|requests)\.(?:get|post|put|patch|delete|request|Client|AsyncClient)$/.test(method)
        )
          for (let i = 1; i + 2 < params.length; i++)
            if (
              value(params[i]) === 'verify' &&
              params[i + 1].name === 'AssignOp' &&
              value(params[i + 2]) === 'False'
            )
              add('tls-verification', params[i]);
      }
    }
    for (let child = n.firstChild; child && !partial; child = child.nextSibling)
      visit(child, vars, depth + 1);
  }
  visit(tree.topNode, new Map());
  if (authCandidate(file, text)) {
    const auth = pythonAuth(tree, text, starts, file);
    const limited = partial || auth.partial || syntaxIncomplete;
    findings.push(
      ...auth.findings.map((r) => (limited ? { ...r, confidence: 'review', reason: 'partial' } : r)),
    );
    partial ||= auth.partial;
  }
  return { findings, partial: partial || syntaxIncomplete };
}
