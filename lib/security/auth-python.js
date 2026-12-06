import { analyzeAuth } from './auth-analysis.js';
import { moduleSymbol, property } from './auth-values.js';
const ignored = new Set([
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ',',
  ':',
  ';',
  '.',
  'Comment',
  'TypeDef',
  'AssignOp',
]);
function children(n) {
  const a = [];
  for (let c = n.firstChild; c; c = c.nextSibling) a.push(c);
  return a;
}
const contents = (n) => children(n).filter((c) => !ignored.has(c.name));
export function pythonAuth(tree, text, starts, file) {
  const importedModules = new Set();
  let nodes = 0,
    partial = false;
  const limit = (d) => {
    if (++nodes > 45000 || d > 120) {
      partial = true;
      return true;
    }
    return false;
  };
  const raw = (n) => (n ? text.slice(n.from, n.to) : '');
  function at(n, kind, fields = {}) {
    let lo = 0,
      hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= n.from) lo = mid;
      else hi = mid;
    }
    return { kind, line: lo + 1, column: n.from - starts[lo] + 1, ...fields };
  }
  function string(n) {
    if (n?.name !== 'String') return null;
    const m = raw(n).match(/^(?:[ru]{0,2})(["'])([^\r\n\\]*?)\1$/i);
    return m ? m[2] : null;
  }
  const publicNames = new Set();
  for (const statement of children(tree.topNode)) {
    if (statement.name !== 'AssignStatement') continue;
    const list = children(statement);
    if (
      list.length !== 3 ||
      list[0].name !== 'VariableName' ||
      raw(list[0]) !== '__all__' ||
      !['TupleExpression', 'ArrayExpression'].includes(list[2].name)
    )
      continue;
    publicNames.clear();
    for (const entry of contents(list[2])) {
      const name = string(entry);
      if (name) publicNames.add(name);
    }
  }
  function expression(n, scope, d) {
    if (!n || limit(d)) return null;
    const c = children(n),
      e = (x) => expression(x, scope, d + 1);
    switch (n.name) {
      case 'VariableName':
        return at(n, 'name', { name: raw(n) });
      case 'Boolean':
        return at(n, 'literal', { value: raw(n) === 'True' });
      case 'Number':
      case 'String':
      case 'None':
        return at(n, 'literal', {
          value:
            n.name === 'String'
              ? (string(n) ?? undefined)
              : n.name === 'None'
                ? null
                : Number(raw(n).replaceAll('_', '')),
        });
      case 'ParenthesizedExpression':
      case 'AwaitExpression':
        return e(c.find((x) => !ignored.has(x.name) && x.name !== 'await'));
      case 'MemberExpression': {
        const k =
          n.lastChild?.name === 'PropertyName'
            ? raw(n.lastChild)
            : c.length === 4
              ? string(c[2])
              : null;
        if (k !== null) return at(n, 'get', { base: e(c[0]), name: k });
        if (
          c.some((x) => x.name === ':') &&
          c.slice(1).every((x) => ignored.has(x.name) || x.name === 'Number')
        )
          return at(n, 'call', { target: at(n, 'get', { base: e(c[0]), name: 'slice' }), args: [] });
        break;
      }
      case 'CallExpression': {
        const args = n.getChild('ArgList'),
          values = [],
          keywords = [];
        if (args) {
          const a = children(args);
          for (let i = 0; i < a.length; i++) {
            const x = a[i];
            if (x.name === 'for') break;
            if (ignored.has(x.name)) continue;
            if (x.name === '*' || x.name === '**') {
              i++;
              values.push(e(a[i]));
              keywords.push('*');
              continue;
            }
            if (x.name === 'VariableName' && a[i + 1]?.name === 'AssignOp') {
              i += 2;
              values.push(e(a[i]));
              keywords.push(raw(x));
            } else {
              values.push(e(x));
              keywords.push(null);
            }
          }
        }
        return at(n, 'call', { target: e(c[0]), args: values, keywords });
      }
      case 'FormatString':
        return at(n, 'compose', { parts: c.filter((x) => x.name === 'FormatReplacement').map(e) });
      case 'FormatReplacement':
        return e(c.find((x) => !ignored.has(x.name)));
      case 'BinaryExpression': {
        const right = n.lastChild,
          left = n.firstChild,
          op = raw(c[1]);
        if (['==', '!=', 'is', 'is not'].includes(op))
          return at(n, 'compare', { left: e(left), right: e(right) });
        if (op === 'or' || op === 'and') return at(n, 'short', { op, left: e(left), right: e(right) });
        if (['+', '%', '*', '-', '/', '//', '^', '&', '|', '<<', '>>'].includes(op))
          return at(n, op === '+' ? 'compose' : 'numeric', {
            parts: [e(left), e(right)],
            format: op === '%',
          });
        break;
      }
      case 'ConditionalExpression':
        return at(n, 'select', { test: e(c[2]), yes: e(c[0]), no: e(c.at(-1)) });
      case 'DictionaryExpression': {
        const entries = [];
        for (let i = 1; i < c.length - 1; i++)
          if (c[i].name === '**' && c[i + 1]) {
            entries.push([null, e(c[++i]), true]);
          } else if (c[i + 1]?.name === ':') {
            entries.push([string(c[i]), e(c[i + 2])]);
            i += 2;
          }
        return at(n, 'object', { entries });
      }
      case 'ArrayExpression':
      case 'TupleExpression':
      case 'SetExpression':
        return at(n, 'object', { entries: contents(n).map((v, i) => [String(i), e(v)]) });
    }
    return at(n, 'unknown', { parts: contents(n).map(e) });
  }
  function imported(n) {
    const c = children(n),
      entries = [],
      i = c.findIndex((x) => x.name === 'import');
    if (i < 0) return entries;
    const from = c[0].name === 'from' ? c.slice(1, i).map(raw).join('') : null;
    let group = [];
    const finish = () => {
      if (!group.length) return;
      const ix = group.findIndex((x) => x.name === 'as'),
        parts = ix < 0 ? group : group.slice(0, ix);
      const source = parts.map(raw).join(''),
        alias = ix < 0 ? (from ? source : source.split('.')[0]) : raw(group[ix + 1]);
      importedModules.add(from ?? source);
      if (/^[A-Za-z_]\w*$/.test(alias))
        entries.push([
          alias,
          from === null ? moduleSymbol('py', source) : property(moduleSymbol('py', from), source, {}),
        ]);
      group = [];
    };
    for (const x of c.slice(i + 1)) {
      if (x.name === ',') finish();
      else if (!ignored.has(x.name)) group.push(x);
    }
    finish();
    return entries;
  }
  function collectLocals(body, into) {
    for (const s of body) {
      if (s.kind === 'assign' || s.kind === 'declare') {
        for (const t of s.targets) if (t?.kind === 'name') into.add(t.name);
      } else if (s.kind === 'import') {
        for (const [name] of s.entries) into.add(name);
      } else if (s.kind === 'function') into.add(s.name);
      else if (s.kind === 'branch') for (const branch of s.paths) collectLocals(branch, into);
    }
  }
  function list(items, scope, d) {
    const out = [];
    for (const n of items) {
      if (!n || ignored.has(n.name)) continue;
      if (limit(d)) break;
      const c = children(n),
        e = (x) => expression(x, scope, d + 1),
        body = (x) => (x ? list(children(x), scope, d + 1) : []);
      switch (n.name) {
        case 'Script':
        case 'Body':
        case 'StatementGroup':
        case 'DecoratedStatement':
          out.push(...list(c, scope, d + 1));
          break;
        case 'ImportStatement':
          out.push(at(n, 'import', { entries: imported(n) }));
          break;
        case 'FunctionDefinition': {
          const name = raw(n.getChild('VariableName')),
            where = (scope ? scope + '.' : '') + name,
            params = [];
          let segment = [];
          const parseParam = () => {
            const param = segment.find((v) => v.name === 'VariableName');
            if (param)
              params.push(
                at(param, 'name', {
                  name: raw(param),
                  boolean: segment.some((p) => p.name === 'TypeDef' && /^:\s*bool\s*$/.test(raw(p))),
                }),
              );
            segment = [];
          };
          for (const v of n.getChild('ParamList') ? children(n.getChild('ParamList')) : []) {
            if (v.name === ',') parseParam();
            else segment.push(v);
          }
          parseParam();
          const b = n.getChild('Body'),
            stmts = b ? list(children(b), where, d + 1) : [],
            locals = new Set();
          collectLocals(stmts, locals);
          out.push(
            at(n, 'function', {
              name,
              scope: where,
              params,
              body: stmts,
              locals,
              publicAPI: !scope && publicNames.has(name),
            }),
          );
          break;
        }
        case 'ClassDefinition': {
          const where = (scope ? scope + '.' : '') + raw(n.getChild('VariableName')),
            b = n.getChild('Body');
          out.push(at(n, 'nested', { scope: where, body: b ? list(children(b), where, d + 1) : [] }));
          break;
        }
        case 'AssignStatement': {
          const i = c.findIndex((x) => x.name === 'AssignOp');
          if (i < 0) break;
          const targets = [];
          for (let j = 0; j < c.length; j++)
            if (c[j].name === 'AssignOp' && j) {
              let k = j - 1;
              if (c[k].name === 'TypeDef') k--;
              if (k >= 0) targets.push(e(c[k]));
            }
          if (c.slice(0, i).some((x) => x.name === ',')) {
            for (const t of c.slice(0, i).filter((x) => x.name === 'VariableName'))
              out.push(at(n, 'assign', { targets: [e(t)], value: null }));
          } else out.push(at(n, 'assign', { targets, value: e(c.at(-1)) }));
          break;
        }
        case 'UpdateStatement':
          out.push(
            at(n, 'expr', {
              value: at(n, 'set', { target: e(c[0]), value: e(c.at(-1)), plus: raw(c[1]) === '+=' }),
            }),
          );
          break;
        case 'DeleteStatement':
          for (const item of c.slice(1))
            if (item.name === 'MemberExpression')
              out.push(at(item, 'expr', { value: at(item, 'remove', { target: e(item) }) }));
          break;
        case 'ReturnStatement':
          out.push(at(n, 'return', { value: e(c[1]) }));
          break;
        case 'RaiseStatement':
          out.push(at(n, 'throw', { value: e(c[1]) }));
          break;
        case 'IfStatement': {
          const bs = c.filter((x) => x.name === 'Body').map(body);
          if (!c.some((x) => x.name === 'else')) bs.push([]);
          out.push(
            at(n, 'branch', {
              test: bs.length === 2 && !c.some((x) => x.name === 'elif') ? e(c[1]) : null,
              conditional: true,
              paths: bs,
            }),
          );
          break;
        }
        case 'TryStatement': {
          const last = c.findIndex((x) => x.name === 'finally');
          out.push(
            at(n, 'branch', {
              paths: (last < 0 ? c : c.slice(0, last)).filter((x) => x.name === 'Body').map(body),
            }),
          );
          if (last >= 0) out.push(...body(c[last + 1]));
          break;
        }
        case 'WhileStatement':
        case 'ForStatement':
          out.push(
            at(n, 'branch', {
              conditional: n.name === 'WhileStatement',
              test: n.name === 'WhileStatement' ? e(c[1]) : null,
              paths: [body(n.getChild('Body')), []],
            }),
          );
          break;
        case 'WithStatement':
          out.push(...body(n.getChild('Body')));
          break;
        case 'ExpressionStatement':
          out.push(at(n, 'expr', { value: e(c[0]) }));
          break;
      }
    }
    return out;
  }
  const result = analyzeAuth(file, 'py', list(children(tree.topNode), '', 0));
  for (const row of result.findings)
    row.bindingModules = row.bindingModules?.filter((name) => importedModules.has(name));
  return { findings: result.findings, partial: partial || result.partial };
}
