import ts from 'typescript';
import { addressProgram, addressValue } from './address-values.js';

function loopback(value) {
  if (typeof value !== 'string' || !/^http:\/\//i.test(value)) return;
  try {
    const u = new URL(value),
      port = Number(u.port || 80);
    if (
      u.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ||
      u.username ||
      u.password ||
      u.pathname.startsWith('/.tracecode') ||
      !/^\/[a-z\d._~/%-]*$/i.test(u.pathname) ||
      port === 4318
    )
      return;
    return { origin: u.origin, port, prefix: u.pathname.replace(/\/+$/, '') };
  } catch {}
}
const prop = (n, k) =>
  n.properties.find((p) => ts.isPropertyAssignment(p) && p.name.text === k)?.initializer;
function replacement(fn, prefix) {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return;
  const arg =
    fn.parameters.length === 1 && ts.isIdentifier(fn.parameters[0].name) && fn.parameters[0].name.text;
  let body = fn.body;
  if (ts.isBlock(body))
    body =
      body.statements.length === 1 && ts.isReturnStatement(body.statements[0])
        ? body.statements[0].expression
        : null;
  if (!arg || !body || !ts.isCallExpression(body) || body.arguments.length !== 2) return;
  const callee = body.expression,
    [pattern, to] = body.arguments;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    callee.name.text !== 'replace' ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== arg ||
    pattern.kind !== ts.SyntaxKind.RegularExpressionLiteral ||
    !ts.isStringLiteralLike(to) ||
    !/^(?:\/[a-z0-9_~/-]*)?$/i.test(to.text) ||
    to.text.startsWith('//')
  )
    return;
  // Accept exactly the literal public prefix anchored at the start; never execute a project regexp.
  const expected = '/^' + prefix.replaceAll('/', '\\/') + '/';
  if (pattern.getText() !== expected) return;
  return to.text.replace(/\/+$/, '');
}
function addressSetting(name) {
  if (typeof name !== 'string') return false;
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  const last = parts.at(-1);
  return (
    last === 'api' ||
    last === 'endpoint' ||
    last === 'baseurl' ||
    (['url', 'uri', 'port', 'origin', 'address', 'base', 'root'].includes(last) &&
      parts.some((p) => ['api', 'endpoint', 'base', 'service', 'backend', 'server'].includes(p)))
  );
}
export function clientBindings(files, original = new Map()) {
  if (![...files.values()].some((s) => /(?:localhost|127\.0\.0\.1|\[::1\])/i.test(s))) return [];
  const { nodes, checker } = addressProgram(files),
    found = [];
  for (const [virtual, ast] of nodes) {
    if (ast.parseDiagnostics.length) continue;
    const file = virtual.slice(1),
      source = original.get(file) ?? file;
    const config = /(?:^|\/)(?:vite|webpack|vue)\.config\.[\w]+$/i.test(source);
    function record(raw, n, extra = {}) {
      const binding = loopback(raw?.value);
      if (!binding) return;
      const evidence = [...new Set((raw.evidence ?? []).map((f) => original.get(f) ?? f))].filter(
        (f) => f !== source,
      );
      found.push({
        ...binding,
        relative: false,
        source,
        ...(source === file && { line: ast.getLineAndCharacterOfPosition(n.getStart(ast)).line + 1 }),
        ...(evidence.length && { definitions: evidence }),
        ...extra,
      });
    }
    const pending = [ast];
    while (pending.length) {
      const n = pending.pop();
      if (config && ts.isPropertyAssignment(n) && n.parent?.parent?.name?.text === 'proxy') {
        const prefix = n.name.text;
        if (typeof prefix !== 'string' || !/^\/[a-z0-9/_~-]+$/i.test(prefix) || prefix.endsWith('/'))
          continue;
        let target = n.initializer,
          upstream = prefix;
        if (ts.isObjectLiteralExpression(target)) {
          if (
            target.properties.some(
              (p) =>
                !ts.isPropertyAssignment(p) ||
                !['target', 'changeOrigin', 'secure', 'rewrite', 'pathRewrite', 'ws'].includes(
                  p.name.text,
                ),
            )
          )
            continue;
          const rewrite = prop(target, 'rewrite'),
            mapping = prop(target, 'pathRewrite');
          if (rewrite && mapping) continue;
          if (rewrite) {
            upstream = replacement(rewrite, prefix);
            if (upstream === undefined) continue;
          }
          if (mapping) {
            if (!ts.isObjectLiteralExpression(mapping) || mapping.properties.length !== 1) continue;
            const pair = mapping.properties[0];
            if (
              !ts.isPropertyAssignment(pair) ||
              pair.name.text !== '^' + prefix ||
              !ts.isStringLiteralLike(pair.initializer) ||
              !/^(?:\/[a-z0-9_~/-]*)?$/i.test(pair.initializer.text) ||
              pair.initializer.text.startsWith('//')
            )
              continue;
            upstream = pair.initializer.text.replace(/\/+$/, '');
          }
          target = prop(target, 'target');
        }
        const raw = addressValue(target, checker);
        const address = loopback(raw?.value);
        if (address && !address.prefix) record(raw, n, { relative: true, prefix, upstream });
        continue;
      }
      if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && n.arguments?.length) {
        const name = n.expression.getText(ast);
        const native = ['fetch', 'Request', 'URL', 'window.fetch', 'globalThis.fetch'].includes(name);
        const direct = native || /^axios(?:\.(?:get|post|put|patch|delete|head|options))?$/.test(name);
        if (
          direct &&
          !(
            native &&
            ts.isIdentifier(n.expression) &&
            checker.getSymbolAtLocation(n.expression)?.declarations?.length
          )
        ) {
          let raw = addressValue(n.arguments[0], checker, { allowPrefix: true });
          if (name === 'URL' && n.arguments[1]) {
            const base = addressValue(n.arguments[1], checker);
            if (raw && typeof raw.value === 'string' && base && typeof base.value === 'string') {
              try {
                raw = {
                  value: new URL(raw.value, base.value).href,
                  evidence: [...base.evidence, ...raw.evidence],
                };
              } catch {
                raw = null;
              }
            }
          }
          record(raw, n);
        }
      }
      if ((ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n)) && addressSetting(n.name?.text)) {
        let raw = addressValue(n.initializer, checker);
        // Retain a declared default on an otherwise unspecified configuration input.
        const init = n.initializer;
        if (
          !raw &&
          init &&
          ts.isBinaryExpression(init) &&
          [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(
            init.operatorToken.kind,
          ) &&
          ts.isIdentifier(init.left) &&
          !checker.getSymbolAtLocation(init.left)?.declarations?.length
        )
          raw = addressValue(init.right, checker);
        record(raw, n);
      }
      ts.forEachChild(n, (c) => {
        pending.push(c);
      });
    }
  }
  return found;
}
