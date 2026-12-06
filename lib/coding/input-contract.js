import ts from 'typescript';
import { parser } from '@lezer/python';

const identifier = /^[A-Za-z_][A-Za-z_0-9]{0,63}$/;
const bound = 80000;

function addOwner(owners, path, parameters) {
  const id = JSON.stringify(path);
  const frame = { parameters, rebound: new Set(), reads: [] };
  owners.set(id, owners.has(id) ? null : frame);
  return frame;
}

function pythonReads(text) {
  const owners = new Map(),
    tree = parser.parse(text);
  let invalid = false;
  const value = (node) => node && text.slice(node.from, node.to);
  function children(node) {
    const out = [];
    for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
    return out;
  }
  function target(node, frame) {
    if (!node || !frame) return;
    if (node.name === 'VariableName') frame.rebound.add(value(node));
    else if (
      ['TupleExpression', 'ArrayExpression', 'ParenthesizedExpression', 'StarredExpression'].includes(
        node.name,
      )
    )
      for (const child of children(node)) target(child, frame);
  }
  function walk(node, owner, frame, predicate, enclosing = frame) {
    if (node.type.isError) {
      invalid = true;
      return;
    }
    const parts = children(node),
      kind = node.name;
    if (kind === 'FunctionDefinition' || kind === 'ClassDefinition') {
      const name = value(node.getChild('VariableName')),
        body = node.getChild('Body');
      if (!name || !body) return;
      if (frame) frame.rebound.add(name);
      const path = [...owner, [kind, name]];
      const parameters = new Set();
      if (kind === 'FunctionDefinition') {
        let head = true;
        for (const child of children(node.getChild('ParamList'))) {
          if (child.name === ',') head = true;
          else if (head && child.name === 'VariableName') {
            parameters.add(value(child));
            head = false;
          } else if (!['(', '*', '**'].includes(child.name)) head = false;
        }
      }
      const inner = kind === 'FunctionDefinition' ? addOwner(owners, path, parameters) : null;
      if (inner) inner.enclosing = frame ?? enclosing;
      walk(body, path, inner, false, inner ?? frame ?? enclosing);
      return;
    }
    if (
      kind === 'LambdaExpression' ||
      kind.includes('Comprehension') ||
      kind === 'GeneratorExpression'
    ) {
      if (frame && value(node).includes(':='))
        for (const param of frame.parameters) frame.rebound.add(param);
      return;
    }
    if (frame) {
      if (kind === 'AssignStatement' || kind === 'UpdateStatement' || kind === 'NamedExpression') {
        const op = parts.findLastIndex((c) =>
          ['AssignOp', 'UpdateOp', 'AssignExpr', ':='].includes(c.name),
        );
        for (const c of parts.slice(0, op < 0 ? 1 : op)) target(c, frame);
      } else if (kind === 'ForStatement') {
        for (const c of parts.slice(
          0,
          parts.findIndex((c) => c.name === 'in'),
        ))
          target(c, frame);
      } else if (kind === 'DeleteStatement') {
        for (const c of parts) target(c, frame);
      }
      if (['WithStatement', 'TryStatement', 'WithItem', 'ExceptClause'].includes(kind)) {
        for (let i = 0; i < parts.length - 1; i++)
          if (parts[i].name === 'as') target(parts[i + 1], frame);
      }
      if (['ImportStatement', 'ScopeStatement', 'MatchStatement'].includes(kind)) {
        // Imports and patterns can introduce names. Unsupported bindings abstain.
        const names = new Set(value(node).match(/[A-Za-z_]\w*/g) ?? []);
        for (const p of frame.parameters) if (names.has(p)) frame.rebound.add(p);
      }
      if (predicate && (kind === 'CallExpression' || kind === 'MemberExpression')) {
        let receiver, key;
        if (kind === 'CallExpression') {
          const access = node.firstChild;
          if (access?.name === 'MemberExpression' && value(access.getChild('PropertyName')) === 'get') {
            receiver = access.firstChild;
            key = node.getChild('ArgList')?.firstChild?.nextSibling;
          }
        } else if (node.getChild('[') && node.getChild(']') && parts.length === 4) {
          receiver = node.firstChild;
          key = parts[2];
        }
        if (
          receiver?.name === 'VariableName' &&
          key?.name === 'String' &&
          frame.parameters.has(value(receiver))
        ) {
          const match = /^(['"])([A-Za-z_]\w{0,63})\1$/.exec(value(key));
          if (match) frame.reads.push({ name: value(receiver), key: match[2], at: node.from });
        }
      }
    }
    if (kind === 'ScopeStatement' && parts[0]?.name === 'nonlocal') {
      const names = new Set(parts.filter((c) => c.name === 'VariableName').map(value));
      for (let parent = frame ? frame.enclosing : enclosing; parent; parent = parent.enclosing)
        for (const p of parent.parameters) if (names.has(p)) parent.rebound.add(p);
    }
    for (const c of parts)
      walk(
        c,
        owner,
        frame,
        predicate ||
          kind === 'ReturnStatement' ||
          kind === 'ConditionalExpression' ||
          (kind === 'IfStatement' && c.name !== 'Body'),
        enclosing,
      );
  }
  // Check the complete parse, including skipped lexical scopes and signatures.
  tree.iterate({
    enter(n) {
      if (n.type.isError) invalid = true;
    },
  });
  if (invalid) return null;
  walk(tree.topNode, [], null, false);
  for (const scope of owners.values()) if (scope) delete scope.enclosing;
  return invalid ? null : owners;
}

function jsReads(file, text) {
  const owners = new Map();
  const name = '/input' + file.slice(file.lastIndexOf('.'));
  const opts = {
    noResolve: true,
    noLib: true,
    allowJs: true,
    types: [],
    target: ts.ScriptTarget.Latest,
    jsx: ts.JsxEmit.Preserve,
  };
  const source = ts.createSourceFile(name, text, opts.target, true);
  if (source.parseDiagnostics.length) return null;
  // The checker resolves lexical symbol identity inside this single in-memory file.
  // No library, project configuration or import can open a file.
  const host = {
    getSourceFile: (p) => (p === name ? source : undefined),
    getDefaultLibFileName: () => '',
    writeFile() {},
    getCurrentDirectory: () => '/',
    getDirectories: () => [],
    fileExists: (p) => p === name,
    readFile: (p) => (p === name ? text : undefined),
    getCanonicalFileName: (p) => p,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };
  let checker;
  const declared = new WeakMap(),
    parameterNames = new Set();
  const resolver = () => (checker ??= ts.createProgram([name], opts, host).getTypeChecker());
  function binding(sym) {
    for (const d of sym?.declarations ?? []) if (declared.has(d)) return declared.get(d);
  }
  function label(n) {
    const k =
      n.name ??
      (ts.isVariableDeclaration(n.parent) || ts.isPropertyAssignment(n.parent) ? n.parent.name : null);
    return k && (ts.isIdentifier(k) || ts.isStringLiteral(k)) ? k.text : null;
  }
  function markBinding(sym) {
    const b = binding(sym);
    if (b) b.frame.rebound.add(b.name);
  }
  // A single direct return over simple named parameters has no intervening
  // declaration, write, or nested scope. Its binding is established by syntax.
  function simpleReturn(n, scope) {
    if (!n.parameters.every((p) => ts.isIdentifier(p.name) && !p.initializer)) return false;
    let e = n.body;
    if (ts.isBlock(e)) {
      if (e.statements.length !== 1 || !ts.isReturnStatement(e.statements[0])) return false;
      e = e.statements[0].expression;
    }
    if (!e) return true;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (
      ts.isIdentifier(e) ||
      ts.isLiteralExpression(e) ||
      [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(
        e.kind,
      )
    )
      return true;
    const key =
      ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name)
        ? e.name.text
        : ts.isElementAccessExpression(e) && ts.isStringLiteral(e.argumentExpression)
          ? e.argumentExpression.text
          : null;
    if (key === null || !ts.isIdentifier(e.expression)) return false;
    if (scope.parameters.has(e.expression.text) && identifier.test(key))
      scope.reads.push({ name: e.expression.text, key, at: e.getStart(source) });
    return true;
  }
  function markTarget(n, frame) {
    if (!parameterNames.size) return;
    if (ts.isIdentifier(n)) {
      if (parameterNames.has(n.text)) markBinding(resolver().getSymbolAtLocation(n));
    } else if (ts.isArrayBindingPattern(n) || ts.isObjectBindingPattern(n))
      for (const element of n.elements) {
        if (ts.isBindingElement(element)) markTarget(element.name, frame);
      }
    else if (ts.isParenthesizedExpression(n) || ts.isSpreadElement(n)) markTarget(n.expression, frame);
    else if (ts.isArrayLiteralExpression(n)) n.elements.forEach((e) => markTarget(e, frame));
    else if (ts.isObjectLiteralExpression(n))
      for (const prop of n.properties) {
        if (ts.isPropertyAssignment(prop)) markTarget(prop.initializer, frame);
        else if (ts.isSpreadAssignment(prop)) markTarget(prop.expression, frame);
        else if (ts.isShorthandPropertyAssignment(prop)) {
          if (parameterNames.has(prop.name.text))
            markBinding(resolver().getShorthandAssignmentValueSymbol(prop));
        }
      }
  }
  function visit(n, path, frame, predicate = false, writing = false) {
    if (ts.isClassLike(n) || (ts.isObjectLiteralExpression(n) && !writing)) {
      const k = label(n);
      // Anonymous containers have no stable identity for methods. Expressions
      // in their properties can still read the enclosing function's input.
      path = k && path ? [...path, [ts.isClassLike(n) ? 'class' : 'object', k]] : null;
    }
    if (ts.isFunctionLike(n)) {
      if (!n.body) return;
      if (frame && ts.isFunctionDeclaration(n) && n.name) markTarget(n.name, frame);
      const k = label(n),
        owner =
          k && path
            ? [
                ...path,
                [
                  ts.SyntaxKind[n.kind],
                  Boolean(ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Static),
                  k,
                ],
              ]
            : null;
      let scope = null;
      if (owner) {
        const params = n.parameters.filter((p) => ts.isIdentifier(p.name));
        scope = addOwner(owners, owner, new Set(params.map((p) => p.name.text)));
        if (simpleReturn(n, scope)) return;
        for (const p of params) {
          parameterNames.add(p.name.text);
          declared.set(p, { frame: scope, name: p.name.text });
        }
        for (const p of n.parameters) if (p.initializer) visit(p.initializer, owner, null);
      }
      visit(n.body, owner, scope, ts.isArrowFunction(n) && !ts.isBlock(n.body));
      return;
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      markTarget(n.left, frame);
      visit(n.left, path, frame, false, true);
      visit(n.right, path, frame, predicate);
      return;
    }
    if (ts.isVariableDeclaration(n) && n.initializer) markTarget(n.name, frame);
    if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
      if (ts.isVariableDeclarationList(n.initializer))
        for (const d of n.initializer.declarations) markTarget(d.name, frame);
      else markTarget(n.initializer, frame);
    }
    if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator)
    ) {
      markTarget(n.operand, frame);
      visit(n.operand, path, frame, false, true);
      return;
    }
    if (ts.isDeleteExpression(n)) {
      visit(n.expression, path, frame, false, true);
      return;
    }
    if (frame && predicate && !writing) {
      let receiver, key;
      if (
        ts.isElementAccessExpression(n) &&
        ts.isStringLiteral(n.argumentExpression) &&
        !(ts.isCallExpression(n.parent) && n.parent.expression === n)
      ) {
        receiver = n.expression;
        key = n.argumentExpression.text;
      } else if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 'get' &&
        n.arguments[0] &&
        ts.isStringLiteral(n.arguments[0])
      ) {
        receiver = n.expression.expression;
        key = n.arguments[0].text;
      } else if (
        ts.isPropertyAccessExpression(n) &&
        !(ts.isCallExpression(n.parent) && n.parent.expression === n)
      ) {
        receiver = n.expression;
        key = n.name.text;
      }
      if (
        receiver &&
        ts.isIdentifier(receiver) &&
        identifier.test(key) &&
        frame.parameters.has(receiver.text) &&
        binding(resolver().getSymbolAtLocation(receiver))?.frame === frame
      )
        frame.reads.push({ name: receiver.text, key, at: n.getStart(source) });
    }
    ts.forEachChild(n, (c) =>
      visit(
        c,
        path,
        frame,
        predicate ||
          ts.isReturnStatement(n) ||
          (ts.isIfStatement(n) && c === n.expression) ||
          (ts.isConditionalExpression(n) && c === n.condition),
        writing,
      ),
    );
  }
  visit(source, [], null);
  return owners;
}

// A note identifies a literal read in a revision of an existing formal parameter.
// Dynamic keys, ambiguous owners and rebound parameters do not establish this fact.
export function inputContractChanges(file, before, after, cache) {
  if (!before || before === after || before.length > bound || after.length > bound) return [];
  const python = /\.py$/i.test(file);
  if (!python && !/\.[cm]?[jt]sx?$/i.test(file)) return [];
  const parse = (s) => {
    try {
      return python ? pythonReads(s) : jsReads(file, s);
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  };
  const next = parse(after);
  const cached = cache && cache.file === file && cache.text === before ? cache.parsed : null;
  if (cache) Object.assign(cache, { file, text: after, parsed: next });
  if (!next || ![...next.values()].some((f) => f?.reads.length)) return [];
  const previous = cached ?? parse(before);
  if (!previous) return [];
  const additions = [];
  for (const [owner, frame] of next) {
    const prior = previous.get(owner);
    if (!frame || !prior) continue;
    const seen = new Set(
      prior.reads.filter((r) => !prior.rebound.has(r.name)).map((r) => JSON.stringify([r.name, r.key])),
    );
    for (const r of frame.reads) {
      const id = JSON.stringify([r.name, r.key]);
      if (
        !seen.has(id) &&
        prior.parameters.has(r.name) &&
        !prior.rebound.has(r.name) &&
        !frame.rebound.has(r.name) &&
        identifier.test(r.name)
      )
        additions.push(r);
      seen.add(id);
    }
  }
  return additions
    .sort((a, b) => a.at - b.at)
    .slice(0, 2)
    .map((r) => ({
      line: after.slice(0, r.at).split(python ? /\r\n|[\r\n]/ : /\r\n|[\r\n\u2028\u2029]/).length,
      receiver: r.name,
      key: r.key,
    }));
}
