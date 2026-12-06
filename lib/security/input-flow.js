import { authCandidate } from './auth-policy.js';
import { typescriptAuth } from './auth-typescript.js';
import ts from 'typescript';
// Intraprocedural evidence. Unknown transformations end a path; a branch can
// keep a possible input source. Nothing in the project is imported or executed.
export function inputFlows(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = [],
    seen = new Set();
  let nodes = 0,
    partial = false;
  const position = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf));
  const member = (n) =>
    ts.isPropertyAccessExpression(n)
      ? n.name.text
      : ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression)
        ? n.argumentExpression.text
        : '';
  function input(n, vars, depth = 0) {
    if (!n || depth > 36) return 0;
    if (ts.isIdentifier(n)) return vars.get(n.text) || 0;
    if (
      ts.isParenthesizedExpression(n) ||
      ts.isNonNullExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isAwaitExpression(n)
    )
      return input(n.expression, vars, depth + 1);
    const name = member(n);
    if (name) {
      const base = n.expression,
        owner = ts.isIdentifier(base) ? base.text : '';
      if (
        (/^(?:req|request|ctx|context)$/.test(owner) &&
          ['body', 'query', 'params', 'url'].includes(name)) ||
        (['search', 'hash', 'href'].includes(name) &&
          (owner === 'location' || member(base) === 'location')) ||
        (name === 'value' && ['target', 'currentTarget'].includes(member(base)))
      )
        return position(n).line + 1;
      return input(base, vars, depth + 1);
    }
    if (
      ts.isBinaryExpression(n) &&
      [
        ts.SyntaxKind.PlusToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
      ].includes(n.operatorToken.kind)
    )
      return input(n.left, vars, depth + 1) || input(n.right, vars, depth + 1);
    if (ts.isConditionalExpression(n))
      return input(n.whenTrue, vars, depth + 1) || input(n.whenFalse, vars, depth + 1);
    if (ts.isTemplateExpression(n))
      for (const span of n.templateSpans) {
        const value = input(span.expression, vars, depth + 1);
        if (value) return value;
      }
    if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      ['URL', 'URLSearchParams', 'FormData'].includes(n.expression.text)
    ) {
      if (n.expression.text === 'FormData') return position(n).line + 1;
      return input(n.arguments?.[0], vars, depth + 1);
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (member(callee) === 'get') return input(callee.expression, vars, depth + 1);
      if (ts.isIdentifier(callee) && callee.text === 'String')
        return input(n.arguments[0], vars, depth + 1);
    }
    return 0;
  }
  function report(rule, n, arg, vars) {
    const sourceLine = input(arg, vars);
    if (!sourceLine) return;
    const { line, character } = position(n),
      key = rule + '@' + n.pos;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ rule, line: line + 1, column: character + 1, sourceLine });
    }
  }
  function assign(pattern, value, vars, locals) {
    if (ts.isIdentifier(pattern)) {
      if (locals && !locals.has(pattern.text))
        locals.set(pattern.text, vars.has(pattern.text) ? vars.get(pattern.text) : null);
      vars.set(pattern.text, value);
      return;
    }
    if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern))
      for (const e of pattern.elements) if (ts.isBindingElement(e)) assign(e.name, value, vars, locals);
  }
  function visit(n, vars, locals, depth = 0) {
    if (!n || partial) return;
    if (++nodes > 45000 || depth > 150) {
      partial = true;
      return;
    }
    const go = (child, env = vars, defs = locals) => visit(child, env, defs, depth + 1);
    if (ts.isFunctionLike(n) && n.body) {
      const inner = new Map(vars);
      for (const p of n.parameters) assign(p.name, 0, inner);
      go(n.body, inner, new Map());
      return;
    }
    if (ts.isBlock(n)) {
      const block = new Map();
      for (const s of n.statements) go(s, vars, block);
      for (const [k, old] of block)
        if (old === null) vars.delete(k);
        else vars.set(k, old);
      return;
    }
    if (ts.isIfStatement(n)) {
      go(n.expression);
      const left = new Map(vars),
        right = new Map(vars);
      go(n.thenStatement, left, new Map());
      if (n.elseStatement) go(n.elseStatement, right, new Map());
      for (const k of vars.keys()) vars.set(k, left.get(k) || right.get(k) || 0);
      return;
    }
    if (
      ts.isPropertyAssignment(n) &&
      ((n.name.text === 'rejectUnauthorized' && n.initializer.kind === ts.SyntaxKind.FalseKeyword) ||
        (n.name.text === 'NODE_TLS_REJECT_UNAUTHORIZED' &&
          ts.isStringLiteral(n.initializer) &&
          n.initializer.text === '0'))
    ) {
      const { line, character } = position(n);
      found.push({ rule: 'tls-verification', line: line + 1, column: character + 1 });
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      member(n.left) === 'NODE_TLS_REJECT_UNAUTHORIZED' &&
      ts.isStringLiteral(n.right) &&
      n.right.text === '0'
    ) {
      const { line, character } = position(n.left);
      found.push({ rule: 'tls-verification', line: line + 1, column: character + 1 });
    }
    if (ts.isVariableDeclaration(n)) {
      if (n.initializer) go(n.initializer);
      assign(n.name, input(n.initializer, vars), vars, locals);
      return;
    }
    if (
      ts.isBinaryExpression(n) &&
      [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken].includes(n.operatorToken.kind)
    ) {
      go(n.right);
      if (['innerHTML', 'outerHTML'].includes(member(n.left)))
        report('html-input', n.left, n.right, vars);
      if (ts.isIdentifier(n.left))
        vars.set(
          n.left.text,
          input(n.right, vars) ||
            (n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ? vars.get(n.left.text) : 0),
        );
      return;
    }
    if (ts.isCallExpression(n)) {
      const name = member(n.expression),
        owner = n.expression.expression;
      if (name === 'insertAdjacentHTML') report('html-input', n.expression, n.arguments[1], vars);
      if (
        ['query', 'execute', 'prepare'].includes(name) &&
        owner &&
        /^(?:db|database|pool|conn(?:ection)?|cursor|sql|client|statement)$/i.test(
          ts.isIdentifier(owner) ? owner.text : member(owner),
        )
      )
        report('sql-input', n.expression, n.arguments[0], vars);
    }
    ts.forEachChild(n, (child) => {
      go(child);
    });
  }
  visit(sf, new Map(), new Map());
  if (authCandidate(file, text)) {
    const auth = typescriptAuth(sf, file);
    const limited = partial || auth.partial || !!sf.parseDiagnostics?.length;
    found.push(
      ...auth.findings.map((r) => (limited ? { ...r, confidence: 'review', reason: 'partial' } : r)),
    );
    partial ||= auth.partial;
  }
  return { findings: found, partial: partial || !!sf.parseDiagnostics?.length };
}
