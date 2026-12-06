import ts from 'typescript';
import { addressProgram, addressValue, declarationOf, importedSource } from './address-values.js';

const httpModules = new Set(['http', 'node:http', 'express', 'fastify', 'koa']);
const portNumber = (v) =>
  /^\d{1,5}$/.test(String(v)) && +v > 0 && +v <= 65535 && +v !== 4318 ? +v : null;
function single(items) {
  return items.length && items.every((x) => x.port === items[0].port) ? items[0] : undefined;
}
function evidence(port, file, line, kind) {
  return { port, source: file, line, kind };
}

export async function capturedNodeListener(snapshot, read, file) {
  const files = new Map(),
    pending = [file];
  let bytes = 0;
  while (pending.length && files.size < 32) {
    const name = pending.pop(),
      size = snapshot.files.get(name)?.size;
    if (files.has(name) || size === undefined || size > 1024 * 1024 || bytes + size > 1024 * 1024)
      continue;
    const source = await read(name);
    files.set(name, source);
    bytes += size;
    for (const spec of ts.preProcessFile(source, true, true).importedFiles) {
      const local = importedSource(name, spec.fileName, (f) => snapshot.files.has(f));
      if (local) pending.push(local);
    }
  }
  if (!files.has(file) || ![...files.values()].some((s) => /\.listen\s*\(/.test(s))) return;
  return nodeListener(files.get(file), file, files);
}
export function nodeListener(source, file, files = new Map([[file, source]])) {
  const { nodes, checker } = addressProgram(files),
    ast = nodes.get('/' + file);
  if (ast.parseDiagnostics.length) return;
  function moduleName(n, depth = 0) {
    if (!n || depth > 10) return;
    if (ts.isPropertyAccessExpression(n)) {
      const name = moduleName(n.expression, depth + 1);
      if (name) return name + '.' + n.name.text;
    }
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'require' &&
      n.arguments.length === 1 &&
      ts.isStringLiteral(n.arguments[0]) &&
      httpModules.has(n.arguments[0].text)
    ) {
      const declared = checker.getSymbolAtLocation(n.expression)?.declarations;
      if (!declared?.length) return n.arguments[0].text;
    }
    if (!ts.isIdentifier(n)) return;
    const d = checker.getSymbolAtLocation(n)?.declarations;
    if (d?.length !== 1) return;
    const decl = d[0];
    if (ts.isImportSpecifier(decl) || ts.isNamespaceImport(decl) || ts.isImportClause(decl)) {
      let owner = decl;
      while (owner && !ts.isImportDeclaration(owner)) owner = owner.parent;
      const name = owner?.moduleSpecifier.text;
      if (!httpModules.has(name)) return;
      return ts.isImportSpecifier(decl) ? name + '.' + (decl.propertyName ?? decl.name).text : name;
    }
    if (ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const)
      return moduleName(decl.initializer, depth + 1);
    if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
      const binding = decl.parent.parent;
      if (ts.isVariableDeclaration(binding) && binding.parent.flags & ts.NodeFlags.Const) {
        const name = moduleName(binding.initializer, depth + 1);
        if (name) return name + '.' + (decl.propertyName ?? decl.name).getText();
      }
    }
  }
  function httpInstance(n, depth = 0) {
    if (!n || depth > 10) return false;
    if (ts.isCallExpression(n) || ts.isNewExpression(n))
      return [
        'http.createServer',
        'node:http.createServer',
        'http.Server',
        'node:http.Server',
        'express',
        'fastify',
        'koa',
      ].includes(moduleName(n.expression));
    if (ts.isIdentifier(n)) {
      const d = declarationOf(n, checker);
      return (
        d &&
        ts.isVariableDeclaration(d) &&
        d.parent.flags & ts.NodeFlags.Const &&
        httpInstance(d.initializer, depth + 1)
      );
    }
    return false;
  }
  const found = [],
    pending = [ast],
    visited = new Set();
  let unknown = false;
  while (pending.length) {
    const n = pending.pop();
    if (visited.has(n)) continue;
    visited.add(n);
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) continue;
    if (
      ts.isImportDeclaration(n) &&
      !n.importClause?.isTypeOnly &&
      ts.isStringLiteral(n.moduleSpecifier)
    ) {
      const from = n.getSourceFile().fileName;
      const file = importedSource(from, n.moduleSpecifier.text, (f) => nodes.has(f));
      const module = file && nodes.get(file);
      if (
        module &&
        !module.parseDiagnostics.length &&
        (!n.importClause ||
          n.importClause.name ||
          !n.importClause.namedBindings?.elements?.every((v) => v.isTypeOnly))
      )
        pending.push(module);
    }
    if (
      ts.isConditionalExpression(n) ||
      ts.isIterationStatement(n, false) ||
      ts.isSwitchStatement(n) ||
      ts.isCatchClause(n) ||
      (ts.isBinaryExpression(n) &&
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken,
        ].includes(n.operatorToken.kind))
    )
      continue;
    if (ts.isIfStatement(n)) {
      if (
        n.expression.kind === ts.SyntaxKind.TrueKeyword ||
        /^(?:require\.main\s*===?\s*module|import\.meta\.main)$/.test(n.expression.getText())
      )
        pending.push(n.thenStatement);
      else if (n.expression.kind === ts.SyntaxKind.FalseKeyword && n.elseStatement)
        pending.push(n.elseStatement);
      continue;
    }
    if (ts.isCallExpression(n)) {
      const fn = n.expression;
      if (ts.isIdentifier(fn)) {
        const d = declarationOf(fn, checker);
        const body =
          d &&
          (ts.isFunctionDeclaration(d)
            ? d.body
            : ts.isVariableDeclaration(d) &&
                d.initializer &&
                (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
              ? d.initializer.body
              : null);
        if (body && !body.getSourceFile().parseDiagnostics.length) pending.push(body);
      }
      if (
        ts.isPropertyAccessExpression(fn) &&
        fn.name.text === 'listen' &&
        httpInstance(fn.expression)
      ) {
        let arg = n.arguments[0];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          const property = arg.properties.filter(
            (p) => ts.isPropertyAssignment(p) && p.name?.text === 'port',
          );
          arg =
            property.length === 1 &&
            arg.properties.every(
              (p) =>
                !ts.isSpreadAssignment(p) &&
                !ts.isComputedPropertyName(p.name) &&
                p.name?.text !== 'path',
            )
              ? property[0].initializer
              : null;
        }
        const port = portNumber(addressValue(arg, checker)?.value);
        if (port) {
          const parsed = n.getSourceFile();
          found.push(
            evidence(
              port,
              parsed.fileName.slice(1),
              parsed.getLineAndCharacterOfPosition(n.getStart(parsed)).line + 1,
              'HTTP listener',
            ),
          );
        } else unknown = true;
      }
    }
    ts.forEachChild(n, (c) => {
      pending.push(c);
    });
  }
  return !unknown ? single(found) : undefined;
}

export function pythonListener(code, file, tree, guards, webObject) {
  if (!/serve_forever|\.run\s*\(/.test(code)) return;
  const value = (n) => n && code.slice(n.from, n.to);
  const children = (n) => {
    const out = [];
    for (let c = n?.firstChild; c; c = c.nextSibling)
      if (!['(', ')', ',', ':', 'Comment'].includes(c.name)) out.push(c);
    return out;
  };
  const quoted = (s) => /^(['"])([^'"\\\r\n]*)\1$/.exec(s ?? '')?.[2];
  const found = [],
    active = new Set();
  let fuel = 4096,
    unknown = false;
  function scalar(n, env, depth = 0) {
    if (!n || depth > 8) return;
    if (n.name === 'String') return quoted(value(n));
    if (n.name === 'Number' && /^\d+$/.test(value(n))) return Number(value(n));
    if (n.name === 'VariableName') return env.get(value(n));
    if (n.name === 'TupleExpression') return children(n).map((c) => scalar(c, env, depth + 1));
    if (n.name !== 'CallExpression') return;
    const fn = canonical(n.firstChild, env);
    const args = children(n.getChild('ArgList'));
    if (['http.server.HTTPServer', 'http.server.ThreadingHTTPServer'].includes(fn)) {
      const tuple = scalar(args[0], env, depth + 1);
      if (
        Array.isArray(tuple) &&
        tuple.length === 2 &&
        ['', '127.0.0.1', 'localhost', '0.0.0.0', '::1', '::'].includes(tuple[0])
      )
        return { http: true, port: portNumber(tuple[1]) };
    }
    if (fn === 'flask.Flask') return { flask: true };
    if (fn === 'uvicorn.run') return;
    if (value(n.firstChild) === 'int' && !env.has('int') && args.length === 1)
      return portNumber(scalar(args[0], env, depth + 1));
    if (
      ['os.getenv', 'os.environ.get'].includes(fn) &&
      args.length === 2 &&
      quoted(value(args[0])) === 'PORT'
    )
      return scalar(args[1], env, depth + 1);
  }
  function canonical(n, env) {
    if (!n) return;
    if (n.name === 'VariableName') return env.get(value(n))?.module;
    if (n.name === 'MemberExpression') {
      const base = canonical(n.firstChild, env);
      if (base) return base + '.' + value(n.lastChild);
    }
  }
  function observe(call, env) {
    const fn = call.firstChild,
      args = children(call.getChild('ArgList'));
    if (fn?.name === 'VariableName' && env.get(value(fn))?.body) {
      const routine = env.get(value(fn));
      if (active.size >= 8 || active.has(routine) || routine.parameters.length !== args.length) return;
      const inner = new Map(env);
      routine.parameters.forEach((p, i) => inner.set(p, scalar(args[i], env)));
      active.add(routine);
      statements(routine.body, inner);
      active.delete(routine);
      return;
    }
    const method = fn?.name === 'MemberExpression' ? value(fn.lastChild) : null;
    const receiver = method ? scalar(fn.firstChild, env) : null;
    let port, kind;
    if (method === 'serve_forever' && receiver?.http) {
      port = receiver.port;
      kind = 'Python HTTP server';
    } else if (
      (method === 'run' && receiver?.flask && value(fn.firstChild) === webObject) ||
      (canonical(fn, env) === 'uvicorn.run' &&
        webObject &&
        (value(args[0]) === webObject || quoted(value(args[0]))?.endsWith(':' + webObject)))
    ) {
      const index = args.findIndex((v, i) => value(v) === 'port' && args[i + 1]?.name === 'AssignOp');
      if (index < 0) return;
      port = portNumber(scalar(args[index + 2], env));
      kind = 'Framework listener';
    }
    if (kind) {
      if (port) found.push(evidence(port, file, code.slice(0, call.from).split('\n').length, kind));
      else unknown = true;
    }
  }
  function statements(block, env) {
    for (const n of children(block)) {
      if (--fuel <= 0) {
        unknown = true;
        return;
      }
      if (n.name === 'ImportStatement') {
        const raw = value(n);
        const from = /^\s*from\s+([\w.]+)\s+import\s+(.+)$/s.exec(raw);
        const parts = (from ? from[2] : raw.replace(/^\s*import\s+/, ''))
          .replace(/[()]/g, '')
          .split(',');
        for (const piece of parts) {
          const match = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(piece);
          if (!match) continue;
          const stem = match[1].split('.')[0];
          env.set(match[2] ?? stem, {
            module: from ? from[1] + '.' + match[1] : match[2] ? match[1] : stem,
          });
        }
      } else if (n.name === 'AssignStatement') {
        if (n.firstChild?.name === 'VariableName') {
          const parts = children(n);
          env.set(
            value(n.firstChild),
            parts.length === 3 && parts[1].name === 'AssignOp' ? scalar(n.lastChild, env) : undefined,
          );
        }
      } else if (n.name === 'FunctionDefinition') {
        const args = children(n.getChild('ParamList')),
          name = value(n.getChild('VariableName'));
        env.set(
          name,
          args.every((c) => c.name === 'VariableName')
            ? { body: n.getChild('Body'), parameters: args.map(value) }
            : undefined,
        );
      } else if (n.name === 'WithStatement') {
        const items = children(n),
          index = items.findIndex((c) => c.name === 'as');
        if (index > 0 && items[index + 1]?.name === 'VariableName')
          env.set(value(items[index + 1]), scalar(items[index - 1], env));
        statements(n.getChild('Body'), env);
      } else if (n.name === 'IfStatement' && guards.includes(n.from))
        statements(n.getChild('Body'), env);
      else if (n.name === 'ExpressionStatement' && n.firstChild?.name === 'CallExpression')
        observe(n.firstChild, env);
      else if (
        ['IfStatement', 'TryStatement', 'ForStatement', 'WhileStatement', 'UpdateStatement'].includes(
          n.name,
        )
      ) {
        // A conditional assignment may invalidate what the following statements can prove.
        const pending = [n];
        while (pending.length) {
          const c = pending.pop();
          if (--fuel <= 0) {
            unknown = true;
            return;
          }
          if (
            ['AssignStatement', 'UpdateStatement'].includes(c.name) &&
            c.firstChild?.name === 'VariableName'
          )
            env.delete(value(c.firstChild));
          if (!['FunctionDefinition', 'ClassDefinition'].includes(c.name)) pending.push(...children(c));
        }
      }
    }
  }
  statements(tree.topNode, new Map());
  return !unknown ? single(found) : undefined;
}

export { imagePorts } from './dockerfile.js';
export function goListener(code, file) {
  if (!code.includes('ListenAndServe')) return;
  const tokens = [];
  for (const m of code.matchAll(
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60|[A-Za-z_]\w*|\d+|[^\s]/g,
  )) {
    if (!m[0].startsWith('//') && !m[0].startsWith('/*')) tokens.push({ word: m[0], at: m.index });
  }
  const at = (i) => tokens[i]?.word,
    aliases = new Set(),
    functions = new Map(),
    results = [];
  for (let i = 0; i < tokens.length; i++) {
    if (at(i) === 'import') {
      const group = at(i + 1) === '(';
      let k = i + (group ? 2 : 1);
      do {
        if (at(k) === ';') {
          k++;
          continue;
        }
        if (!at(k) || at(k) === ')') break;
        const alias = /^["\x60]/.test(at(k)) ? 'http' : at(k++);
        if (/^["\x60]net\/http["\x60]$/.test(at(k) ?? '') && /^\w+$/.test(alias)) aliases.add(alias);
        k++;
      } while (group && k < tokens.length);
    }
    if (
      at(i) === 'func' &&
      /^\w+$/.test(at(i + 1) ?? '') &&
      at(i + 2) === '(' &&
      at(i + 3) === ')' &&
      at(i + 4) === '{'
    ) {
      const name = at(i + 1),
        start = i + 5;
      let level = 1,
        k = start;
      for (; k < tokens.length && level; k++) {
        if (at(k) === '{') level++;
        else if (at(k) === '}') level--;
      }
      if (!level) functions.set(name, [start, k - 1]);
      i = k - 1;
    }
  }
  const seen = new Set(),
    pending = ['main'];
  while (pending.length) {
    const name = pending.pop();
    if (seen.has(name) || !functions.has(name)) continue;
    seen.add(name);
    const [begin, end] = functions.get(name);
    let nested = 0;
    if (
      tokens
        .slice(begin, end)
        .some(
          ({ word }, k) =>
            aliases.has(word) &&
            ((at(begin + k + 1) === ':' && at(begin + k + 2) === '=') || at(begin + k - 1) === 'var'),
        )
    )
      continue;
    for (let i = begin; i < end; i++) {
      if (at(i) === '{') {
        nested++;
        continue;
      }
      if (at(i) === '}') {
        nested--;
        continue;
      }
      if (nested) continue;
      if (at(i) === 'return') break;
      if (at(i + 1) === '(' && at(i + 2) === ')' && functions.has(at(i))) pending.push(at(i));
      if (
        !aliases.has(at(i)) ||
        at(i + 1) !== '.' ||
        at(i + 2) !== 'ListenAndServe' ||
        at(i + 3) !== '('
      )
        continue;
      const m = /^["\x60](?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::1\]|\[::\]|):(\d{1,5})["\x60]$/.exec(
        at(i + 4) ?? '',
      );
      if (!m || at(i + 5) !== ',' || !portNumber(m[1])) return;
      results.push(
        evidence(
          Number(m[1]),
          file,
          code.slice(0, tokens[i].at).split('\n').length,
          'Go HTTP listener',
        ),
      );
    }
  }
  return single(results);
}
