import ts from 'typescript';
import { parseFragment } from 'parse5';

const nativeTags = new Set(['button', 'input', 'select', 'textarea', 'summary', 'a']);
const keyEvent = (e) => /^(?:keydown|keyup|keypress)$/.test(e);
function htmlSites(text) {
  const sites = [];
  function visit(n) {
    const attributes = new Set((n.attrs ?? []).map((a) => a.name));
    if (
      n.tagName &&
      !nativeTags.has(n.tagName) &&
      attributes.has('onclick') &&
      !['onkeydown', 'onkeyup', 'onkeypress'].some((k) => attributes.has(k))
    ) {
      const line = n.sourceCodeLocation?.attrs?.onclick?.startLine;
      if (line) sites.push({ line, kind: 'HTML element' });
    }
  }
  const stack = [parseFragment(text, { sourceCodeLocationInfo: true })];
  let scanned = 0;
  while (stack.length && sites.length < 3 && scanned++ < 24000) {
    const n = stack.pop();
    visit(n);
    for (let i = (n.childNodes?.length ?? 0) - 1; i >= 0; i--) stack.push(n.childNodes[i]);
  }
  return sites;
}
const scope = (n) => ts.isBlock(n) || ts.isSourceFile(n) || ts.isFunctionLike(n);
function declarationKind(n) {
  if (!n) return null;
  if (ts.isNewExpression(n)) return 'constructed';
  if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return null;
  const member = n.expression.name.text,
    arg = n.arguments[0],
    literal = arg && ts.isStringLiteralLike(arg) ? arg.text.toLowerCase() : null;
  if (member === 'createElement' && literal) return nativeTags.has(literal) ? 'native' : 'element';
  if (
    member === 'querySelector' &&
    literal &&
    /^(?:button|select|textarea|summary|a\[href\]|input\[type=["']?(?:button|submit)["']?\])$/.test(
      literal,
    )
  )
    return 'native';
  if (['addTo', 'appendTo', 'mountTo', 'attachTo'].includes(member)) return 'view';
  return null;
}
export function keyboardSites(file, text) {
  if (typeof text !== 'string' || text.length > 180000 || !/(?:click|onClick)/i.test(text)) return [];
  if (/\.html?$/i.test(file)) return htmlSites(text);
  if (!/\.[cm]?[jt]sx?$/i.test(file)) return [];
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (tree.parseDiagnostics?.length) return [];
  const symbols = new Map(),
    events = [],
    jsx = [];
  function bind(env, name, value) {
    let names = symbols.get(env);
    if (!names) symbols.set(env, (names = new Map()));
    names.set(name, names.has(name) ? null : value);
  }
  function visit(n, env) {
    if (scope(n)) env = n;
    if (ts.isParameter(n) && ts.isIdentifier(n.name)) bind(env, n.name.text, null);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const kind = declarationKind(n.initializer);
      bind(env, n.name.text, kind ? { kind, click: 0, keys: false, dom: false } : null);
    }
    if (
      (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
      ts.isIdentifier(n.tagName) &&
      /^[a-z]/.test(n.tagName.text) &&
      !nativeTags.has(n.tagName.text)
    ) {
      const props = n.attributes.properties;
      if (!props.some((p) => ts.isJsxSpreadAttribute(p))) {
        const click = props.find((p) => p.name?.text === 'onClick');
        if (click && !props.some((p) => ['onKeyDown', 'onKeyUp', 'onKeyPress'].includes(p.name?.text)))
          jsx.push({
            line: tree.getLineAndCharacterOfPosition(click.getStart(tree)).line + 1,
            kind: 'JSX element',
          });
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(n.left) &&
      ts.isIdentifier(n.left.expression)
    ) {
      const key = n.left.name.text.toLowerCase();
      if (['onclick', 'onkeydown', 'onkeyup', 'onkeypress', 'tabindex'].includes(key))
        events.push({
          env,
          receiver: n.left.expression.text,
          kinds: [key === 'tabindex' ? 'dom' : key.slice(2)],
          line: tree.getLineAndCharacterOfPosition(n.getStart(tree)).line + 1,
        });
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression)
    ) {
      const receiver = n.expression.expression.text,
        method = n.expression.name.text,
        arg = n.arguments[0];
      if (
        [
          'on',
          'addEventListener',
          'getElement',
          'setAttribute',
          'focus',
          'getBoundingClientRect',
        ].includes(method)
      ) {
        const kinds = [];
        if (['on', 'addEventListener'].includes(method)) {
          if (arg && ts.isStringLiteralLike(arg)) kinds.push(...arg.text.split(/[\s.]+/));
          else if (method === 'on' && arg && ts.isObjectLiteralExpression(arg))
            for (const p of arg.properties)
              if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)))
                kinds.push(p.name.text);
        } else kinds.push('dom');
        if (kinds.length)
          events.push({
            env,
            receiver,
            method,
            kinds,
            line: tree.getLineAndCharacterOfPosition(n.getStart(tree)).line + 1,
          });
      }
    }
    ts.forEachChild(n, (x) => visit(x, env));
  }
  visit(tree, tree);
  for (const e of events) {
    let env = e.env;
    while (env && !symbols.get(env)?.has(e.receiver)) {
      do {
        env = env.parent;
      } while (env && !scope(env));
    }
    const s = symbols.get(env)?.get(e.receiver);
    if (!s) continue;
    s.dom ||= e.kinds.includes('dom');
    s.keys ||= e.kinds.some(keyEvent);
    if (e.kinds.includes('click')) s.click ||= e.line;
  }
  const out = [...jsx];
  for (const names of symbols.values())
    for (const s of names.values()) {
      if (s?.click && !s.keys && s.kind !== 'native' && (s.kind !== 'constructed' || s.dom))
        out.push({ line: s.click, kind: s.kind === 'element' ? 'HTML element' : 'custom view' });
    }
  return out.sort((a, b) => a.line - b.line).slice(0, 3);
}
export function keyboardCheckMessage(sites) {
  if (!sites.length) return null;
  return (
    'Keyboard check: in this saved revision, the ' +
    sites[0].kind +
    ' at line ' +
    sites[0].line +
    ' has a click binding. Its receiver has no explicit keyboard binding in this source. Use the applicable Enter or Space key on each focus target and check the resulting state on the control named in the request. Delegated handlers may provide the behavior.'
  );
}
