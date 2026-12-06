import { parse } from 'parse5';
import { parser as python } from '@lezer/python';
import postcss from 'postcss';
import { typeScript } from './typescript.js';

// Named owners can establish which control or declaration survived a rewrite.
// Anonymous scopes form barriers: losing a button must never select its whole form.
export function sourceOwners(file, text) {
  if (text.length > 512 * 1024) return null;
  const owners = [],
    keys = new Map();
  let visited = 0;
  const tick = () => {
    if (++visited > 60000) throw Error('analysis limit');
  };
  function add(from, to, key, entry, kind, hints, family) {
    const item = { from, to, key, entry, kind, hints, family, proofs: key ? new Set() : null };
    owners.push(item);
    if (key) keys.set(key, keys.has(key) ? null : item);
    return item;
  }
  // Each distinct authored link counts once, even if it occurs many times.
  function proof(item, value) {
    if (item.proofs.has(value)) return;
    if (item.proofs.size >= 48) item.limited = true;
    else item.proofs.add(value);
  }
  function callProof(item, callee) {
    if (
      !item?.key ||
      !callee ||
      callee.length > 180 ||
      !/^[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*){0,5}$/u.test(callee)
    )
      return;
    const name = callee.split('.').at(-1);
    if (
      name.length < 4 ||
      /^(?:console|Math|JSON|Object|Array|String|Number|Promise|logging|logger)\./.test(callee) ||
      /^(?:print|range|list|dict|append|extend|format|then|catch|finally|push|slice|join|split|trim|toString|map|filter|reduce|close|open|commit|rollback|execute|json)$/.test(
        name,
      )
    )
      return;
    proof(item, 'call/' + callee);
  }
  try {
    if (/\.html?$/i.test(file)) {
      const queue = [parse(text, { sourceCodeLocationInfo: true })];
      for (let i = 0; i < queue.length; i++) {
        tick();
        const n = queue[i],
          loc = n.sourceCodeLocation;
        if (n.childNodes) for (const child of n.childNodes) queue.push(child);
        if (n.content) queue.push(n.content);
        if (!n.tagName || !loc?.startTag) continue;
        const key = ['id', 'data-testid', 'data-test', 'data-tracecode-feature']
          .map((name) =>
            n.attrs.find(
              (a) => a.name === name && a.value && a.value.length <= 240 && !/[{}]/.test(a.value),
            ),
          )
          .find(Boolean);
        const item = add(
          loc.startOffset,
          loc.endOffset,
          key && JSON.stringify([n.namespaceURI, n.tagName, key.name, key.value]),
          loc.startOffset,
          'control',
          n.attrs
            .filter(
              (a) =>
                a !== key &&
                a.value !== key?.value &&
                [
                  'id',
                  'data-testid',
                  'data-test',
                  'data-tracecode-feature',
                  'data-action',
                  'aria-controls',
                  'form',
                  'name',
                  'href',
                ].includes(a.name) &&
                a.value.length > 1 &&
                a.value.length <= 160 &&
                !/[{}]/.test(a.value),
            )
            .map((a) => JSON.stringify([a.name, a.value])),
          JSON.stringify(['html', n.namespaceURI, n.tagName]),
        );
        item.openEnd = loc.startTag.endOffset;
        if (item.key) for (const hint of item.hints) item.proofs.add(hint);
      }
    } else if (/\.[cm]?[jt]sx?$/i.test(file)) {
      const ts = typeScript();
      const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      if (ast.parseDiagnostics.length) return null;
      function visit(n, parents, owner) {
        tick();
        const fn = ts.isFunctionLike(n) && n.body;
        if (fn || ts.isClassLike(n) || ts.isModuleDeclaration(n) || ts.isObjectLiteralExpression(n)) {
          let name = n.name;
          if (
            !name &&
            (ts.isVariableDeclaration(n.parent) ||
              ts.isPropertyAssignment(n.parent) ||
              ts.isPropertyDeclaration(n.parent))
          )
            name = n.parent.name;
          const label =
            name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name))
              ? name.text
              : '';
          const scope =
            parents && parents.length < 40 && label && label.length <= 160
              ? [...parents, [n.kind, label]]
              : null;
          owner = add(
            n.getStart(ast),
            n.end,
            scope && JSON.stringify(scope),
            name?.getStart(ast) ?? n.getStart(ast),
            'declaration',
            undefined,
            scope && JSON.stringify(['script', ...parents, n.kind]),
          );
          parents = scope;
        }
        if (
          owner?.key &&
          ts.isCallExpression(n) &&
          n.expression.end - n.expression.pos <= 180 &&
          (ts.isIdentifier(n.expression) || ts.isPropertyAccessExpression(n.expression))
        )
          callProof(owner, n.expression.getText(ast));
        ts.forEachChild(n, (child) => visit(child, parents, owner));
      }
      visit(ast, []);
    } else if (/\.py$/i.test(file)) {
      const tree = python.parse(text);
      const visit = (node, parents, owner) => {
        tick();
        if (node.type.isError) throw Error('incomplete source');
        if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(node.name)) {
          const name = node.getChild('VariableName');
          const scope =
            parents &&
            parents.length < 40 &&
            name &&
            name.to - name.from <= 160 &&
            node.name !== 'LambdaExpression'
              ? [...parents, [node.name, text.slice(name.from, name.to)]]
              : null;
          owner = add(
            node.from,
            node.to,
            scope && JSON.stringify(scope),
            name?.from ?? node.from,
            'declaration',
            undefined,
            scope && JSON.stringify(['python', ...parents, node.name]),
          );
          parents = scope;
        }
        if (
          owner?.key &&
          node.name === 'CallExpression' &&
          node.firstChild &&
          node.firstChild.to - node.firstChild.from <= 180
        )
          callProof(owner, text.slice(node.firstChild.from, node.firstChild.to));
        for (let child = node.firstChild; child; child = child.nextSibling)
          visit(child, parents, owner);
      };
      visit(tree.topNode, []);
    } else if (/\.css$/i.test(file)) {
      postcss.parse(text, { from: undefined }).walkRules((rule) => {
        tick();
        const path = [['rule', rule.selector.trim()]];
        for (let p = rule.parent; p && p.type !== 'root'; p = p.parent)
          path.unshift(p.type === 'atrule' ? [p.name, p.params] : [p.type, p.selector]);
        const item = add(
          rule.source.start.offset,
          rule.source.end.offset + 1,
          JSON.stringify(path),
          rule.source.start.offset,
          'rule',
          undefined,
          JSON.stringify(['css', ...path.slice(0, -1)]),
        );
        for (const d of rule.nodes ?? []) {
          if (
            d.type === 'decl' &&
            d.prop.length <= 96 &&
            d.value.length <= 160 &&
            !/^(?:0(?:px)?|none|auto|inherit|initial|unset|block|inline|normal|transparent)$/i.test(
              d.value.trim(),
            )
          )
            proof(item, JSON.stringify([d.prop, d.value.trim(), !!d.important]));
        }
      });
    } else return null;
  } catch {
    return null;
  }
  owners.sort((a, b) => a.from - b.from || b.to - a.to);
  const stack = [];
  for (const item of owners) {
    while (stack.length && stack.at(-1).to <= item.from) stack.pop();
    const parent = stack.at(-1);
    if (parent && item.to > parent.to) return null;
    item.parent = parent;
    stack.push(item);
  }
  return {
    all: owners,
    keys,
    at(offset, namedOnly = false) {
      let lo = 0,
        hi = owners.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (owners[mid].from <= offset) lo = mid + 1;
        else hi = mid;
      }
      for (let o = owners[lo - 1]; o; o = o.parent)
        if (offset < o.to && (!namedOnly || o.key)) return o;
    },
  };
}
