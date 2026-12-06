import ts from 'typescript';
import { analyzeAuth } from './auth-analysis.js';
import { moduleSymbol, property } from './auth-values.js';

export function typescriptAuth(sf, file) {
  let nodes = 0,
    partial = false;
  const limit = (depth) => {
    if (++nodes > 45000 || depth > 120) {
      partial = true;
      return true;
    }
    return false;
  };
  function at(n, kind, fields = {}) {
    const loc = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    return { kind, line: loc.line + 1, column: loc.character + 1, ...fields };
  }
  const key = (n) =>
    n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) ? n.text : null;
  const parts = (n) => {
    const a = [];
    ts.forEachChild(n, (c) => {
      a.push(c);
    });
    return a;
  };
  function target(n, scope, depth) {
    if (!n || limit(depth)) return null;
    if (ts.isIdentifier(n)) return at(n, 'name', { name: n.text });
    if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) {
      const entries = [];
      for (const [i, e] of n.elements.entries())
        if (ts.isBindingElement(e) && !e.dotDotDotToken) {
          const k = ts.isArrayBindingPattern(n) ? String(i) : key(e.propertyName ?? e.name);
          if (k !== null) entries.push([k, target(e.name, scope, depth + 1)]);
        }
      return at(n, 'pattern', { entries });
    }
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n))
      return expression(n, scope, depth + 1);
    return null;
  }
  const namesOf = (t) =>
    !t
      ? []
      : t.kind === 'name'
        ? [t.name]
        : t.kind === 'pattern'
          ? t.entries.flatMap(([, v]) => namesOf(v))
          : [];
  const publicNames = new Set();
  for (const entry of sf.statements) {
    if (
      ts.isExportDeclaration(entry) &&
      !entry.isTypeOnly &&
      !entry.moduleSpecifier &&
      entry.exportClause &&
      ts.isNamedExports(entry.exportClause)
    ) {
      for (const member of entry.exportClause.elements)
        if (!member.isTypeOnly) publicNames.add((member.propertyName ?? member.name).text);
    } else if (ts.isExportAssignment(entry) && ts.isIdentifier(entry.expression))
      publicNames.add(entry.expression.text);
    else if (
      ts.canHaveModifiers(entry) &&
      ts.getModifiers(entry)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      if (entry.name && ts.isIdentifier(entry.name)) publicNames.add(entry.name.text);
      if (ts.isVariableStatement(entry))
        for (const decl of entry.declarationList.declarations)
          if (ts.isIdentifier(decl.name)) publicNames.add(decl.name.text);
    }
  }
  function fn(n, scope, depth, hint = '') {
    const name = key(n.name) ?? hint,
      where = (scope ? scope + '.' : '') + (name || '<callback>');
    const params = n.parameters
      .map((p) => {
        const value = target(p.name, where, depth + 1);
        if (value && p.type?.kind === ts.SyntaxKind.BooleanKeyword) value.boolean = true;
        return value;
      })
      .filter(Boolean);
    const body = ts.isBlock(n.body)
      ? list(n.body.statements, where, depth + 1)
      : [at(n.body, 'return', { value: expression(n.body, where, depth + 1) })];
    const classMethod =
      ts.isMethodDeclaration(n) &&
      ts.isClassDeclaration(n.parent) &&
      publicNames.has(n.parent.name?.text) &&
      !ts.isPrivateIdentifier(n.name) &&
      !(ts.getModifiers(n) ?? []).some((m) =>
        [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword].includes(m.kind),
      );
    return at(n, 'function', {
      name,
      scope: where,
      params,
      body,
      publicAPI: classMethod || (!scope && (publicNames.has(name) || ts.isExportAssignment(n.parent))),
    });
  }
  function expression(n, scope, depth, hint = '') {
    if (!n || limit(depth)) return null;
    const e = (x, h = '') => expression(x, scope, depth + 1, h);
    if (ts.isDeleteExpression(n)) return at(n, 'remove', { target: e(n.expression) });
    if (ts.isIdentifier(n)) return at(n, 'name', { name: n.text });
    if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n))
      return at(n, 'literal', { value: ts.isNumericLiteral(n) ? Number(n.text) : n.text });
    if (
      n.kind === ts.SyntaxKind.TrueKeyword ||
      n.kind === ts.SyntaxKind.FalseKeyword ||
      n.kind === ts.SyntaxKind.NullKeyword
    )
      return at(n, 'literal', {
        value: n.kind === ts.SyntaxKind.NullKeyword ? null : n.kind === ts.SyntaxKind.TrueKeyword,
      });
    if (
      ts.isParenthesizedExpression(n) ||
      ts.isNonNullExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isAwaitExpression(n) ||
      ts.isSatisfiesExpression(n) ||
      ts.isTypeAssertionExpression(n)
    )
      return e(n.expression);
    if (ts.isPropertyAccessExpression(n))
      return at(n, 'get', { base: e(n.expression), name: n.name.text });
    if (
      ts.isElementAccessExpression(n) &&
      n.argumentExpression &&
      ts.isStringLiteralLike(n.argumentExpression)
    )
      return at(n, 'get', { base: e(n.expression), name: n.argumentExpression.text });
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const name = key(n.expression.name ?? n.expression) ?? 'callback',
        arg = n.arguments?.[0];
      const route =
        /^(?:get|post|put|patch|delete|use|on)$/.test(name) && arg && ts.isStringLiteralLike(arg)
          ? name + '/' + arg.text.slice(0, 120)
          : name;
      return at(n, 'call', {
        target: e(n.expression),
        args: (n.arguments ?? []).map((x, i) => e(x, route + '#' + i)),
      });
    }
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      const attributes = (n.openingElement ?? n).attributes?.properties ?? [],
        children = n.children ?? [];
      return at(n, 'unknown', {
        parts: [
          ...attributes.map((a) => e(a.initializer ?? a.expression)),
          ...children.map((c) => e(c)),
        ],
      });
    }
    if (ts.isJsxExpression(n)) return e(n.expression);
    if (ts.isFunctionExpression(n) || ts.isArrowFunction(n)) return fn(n, scope, depth + 1, hint);
    if (ts.isTemplateExpression(n))
      return at(n, 'compose', { parts: n.templateSpans.map((s) => e(s.expression)) });
    if (ts.isArrayLiteralExpression(n))
      return at(n, 'object', { entries: n.elements.map((x, i) => [String(i), e(x)]) });
    if (ts.isObjectLiteralExpression(n)) {
      const entries = [];
      for (const p of n.properties) {
        if (ts.isPropertyAssignment(p))
          entries.push([key(p.name), e(p.initializer, key(p.name) ?? '')]);
        else if (ts.isShorthandPropertyAssignment(p)) entries.push([p.name.text, e(p.name)]);
        else if (ts.isSpreadAssignment(p)) entries.push([null, e(p.expression), true]);
        else if (ts.isMethodDeclaration(p) && p.body)
          entries.push([key(p.name), fn(p, scope, depth + 1)]);
      }
      return at(n, 'object', { entries });
    }
    if (ts.isConditionalExpression(n))
      return at(n, 'select', { test: e(n.condition), yes: e(n.whenTrue), no: e(n.whenFalse) });
    if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind,
        S = ts.SyntaxKind;
      if (k === S.EqualsToken || k === S.PlusEqualsToken)
        return at(n, 'set', {
          target: target(n.left, scope, depth + 1),
          value: e(n.right, key(n.left) ?? ''),
          plus: k === S.PlusEqualsToken,
        });
      if (
        [
          S.EqualsEqualsToken,
          S.EqualsEqualsEqualsToken,
          S.ExclamationEqualsToken,
          S.ExclamationEqualsEqualsToken,
        ].includes(k)
      )
        return at(n, 'compare', { left: e(n.left), right: e(n.right) });
      if ([S.BarBarToken, S.QuestionQuestionToken, S.AmpersandAmpersandToken].includes(k))
        return at(n, 'short', {
          op: k === S.BarBarToken ? 'or' : k === S.AmpersandAmpersandToken ? 'and' : 'nullish',
          left: e(n.left),
          right: e(n.right),
        });
      if (
        [
          S.PlusToken,
          S.MinusToken,
          S.AsteriskToken,
          S.PercentToken,
          S.SlashToken,
          S.CaretToken,
          S.BarToken,
          S.AmpersandToken,
          S.LessThanLessThanToken,
          S.GreaterThanGreaterThanToken,
          S.GreaterThanGreaterThanGreaterThanToken,
        ].includes(k)
      )
        return at(n, k === S.PlusToken ? 'compose' : 'numeric', { parts: [e(n.left), e(n.right)] });
    }
    return at(n, 'unknown', {
      parts: parts(n)
        .filter(ts.isExpression)
        .map((x) => e(x)),
    });
  }
  function list(items, scope, depth) {
    const out = [];
    for (const n of items) {
      if (!n || limit(depth)) break;
      const st = (x) => list(x ? [x] : [], scope, depth + 1),
        e = (x, h = '') => expression(x, scope, depth + 1, h);
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
        const m = moduleSymbol('js', n.moduleSpecifier.text),
          c = n.importClause,
          entries = [];
        if (c) {
          if (c.name) entries.push([c.name.text, c.isTypeOnly ? {} : m]);
          const b = c.namedBindings;
          if (b && ts.isNamespaceImport(b)) entries.push([b.name.text, c.isTypeOnly ? {} : m]);
          else if (b)
            for (const v of b.elements)
              entries.push([
                v.name.text,
                c.isTypeOnly || v.isTypeOnly ? {} : property(m, key(v.propertyName ?? v.name), {}),
              ]);
        }
        out.push(at(n, 'import', { entries }));
      } else if (ts.isVariableStatement(n) || ts.isVariableDeclarationList(n)) {
        const declarations = ts.isVariableStatement(n) ? n.declarationList : n;
        for (const v of declarations.declarations) {
          const t = target(v.name, scope, depth + 1);
          out.push(
            at(v, 'declare', {
              targets: [t],
              names: namesOf(t),
              lexical: !!(declarations.flags & ts.NodeFlags.BlockScoped),
              value: e(v.initializer, key(v.name) ?? ''),
            }),
          );
        }
      } else if (ts.isFunctionDeclaration(n) && n.body) out.push(fn(n, scope, depth + 1));
      else if (ts.isBlock(n)) {
        out.push(at(n, 'block', { body: list(n.statements, scope, depth + 1) }));
      } else if (ts.isReturnStatement(n)) out.push(at(n, 'return', { value: e(n.expression) }));
      else if (ts.isThrowStatement(n)) out.push(at(n, 'throw', { value: e(n.expression) }));
      else if (ts.isIfStatement(n))
        out.push(
          at(n, 'branch', {
            conditional: true,
            test: e(n.expression),
            paths: [st(n.thenStatement), st(n.elseStatement)],
          }),
        );
      else if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n)
      ) {
        if (n.initializer)
          out.push(
            ...(ts.isVariableDeclarationList(n.initializer)
              ? st(n.initializer)
              : [at(n, 'expr', { value: e(n.initializer) })]),
          );
        if (ts.isDoStatement(n)) out.push(...st(n.statement));
        else
          out.push(
            at(n, 'branch', {
              conditional: ts.isWhileStatement(n) || ts.isForStatement(n),
              paths: [st(n.statement), []],
              test: e(n.condition ?? n.expression),
            }),
          );
      } else if (ts.isTryStatement(n)) {
        out.push(
          at(n, 'branch', { paths: [st(n.tryBlock), st(n.catchClause?.block)] }),
          ...st(n.finallyBlock),
        );
      } else if (ts.isClassDeclaration(n)) {
        const name = key(n.name) ?? '<class>',
          classScope = (scope ? scope + '.' : '') + name;
        const body = n.members.flatMap((m) =>
          ts.isFunctionLike(m) && m.body
            ? [fn(m, classScope, depth + 1)]
            : m.initializer
              ? [at(m, 'expr', { value: e(m.initializer, key(m.name) ?? '') })]
              : [],
        );
        out.push(at(n, 'nested', { scope: classScope, body }));
      } else if (ts.isExpressionStatement(n)) out.push(at(n, 'expr', { value: e(n.expression) }));
      else if (ts.isExportAssignment(n)) out.push(at(n, 'export', { value: e(n.expression) }));
      else if (ts.isSwitchStatement(n))
        out.push(
          at(n, 'branch', {
            test: e(n.expression),
            paths: [...n.caseBlock.clauses.map((c) => list(c.statements, scope, depth + 1)), []],
          }),
        );
    }
    return out;
  }
  const result = analyzeAuth(file, 'js', list(sf.statements, '', 0));
  return { findings: result.findings, partial: partial || result.partial };
}
