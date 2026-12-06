import { parse } from 'parse5';
import MagicString from 'magic-string';
import ts from 'typescript';
import { annotations, functionName, intrinsic } from '../../sdk/jsx.js';

function escapeAttr(s) {
  return s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}
export function annotateHtml(html, file, hash) {
  const doc = parse(html, { sourceCodeLocationInfo: true }),
    edits = new MagicString(html),
    stack = [doc];
  while (stack.length) {
    const n = stack.pop();
    stack.push(...(n.childNodes ?? []));
    if (n.content) stack.push(n.content);
    const loc = n.sourceCodeLocation?.startTag;
    for (const attribute of ['onclick', 'oninput', 'onchange', 'onsubmit']) {
      const inline = n.sourceCodeLocation?.attrs?.[attribute];
      if (!inline) continue;
      const body = n.attrs.find((a) => a.name === attribute)?.value;
      if (body !== undefined)
        edits.overwrite(
          inline.startOffset,
          inline.endOffset,
          attribute +
            '="' +
            escapeAttr(
              'return globalThis[Symbol.for("tracecode.studio.inline")](event,function(event){' +
                body +
                '\n},this)',
            ) +
            '"',
        );
    }
    if (
      !loc ||
      ['html', 'body', 'head', 'script', 'style', 'link', 'meta', 'title', 'base'].includes(
        n.tagName,
      ) ||
      n.attrs?.some((a) => a.name === 'data-tracecode-file')
    )
      continue;
    const nameEnd = /^<[^\s/>]+/.exec(html.slice(loc.startOffset, loc.endOffset))?.[0].length;
    if (nameEnd)
      edits.appendLeft(
        loc.startOffset + nameEnd,
        ' data-tracecode-file="' +
          escapeAttr(file) +
          '" data-tracecode-line="' +
          loc.startLine +
          '" data-tracecode-column="' +
          loc.startCol +
          '" data-tracecode-hash="' +
          hash +
          '"',
      );
  }
  return edits.toString();
}
export function transformFile(src, file, hash) {
  if (/\.html?$/i.test(file)) return annotateHtml(src, file, hash);
  if (/\.d\.[cm]?ts$/.test(file)) return src;
  const jsx = /[jt]sx$/.test(file);
  const kind = jsx ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const ast = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
  if (ast.parseDiagnostics.length) return src;
  const output = new MagicString(src);
  let counter = 0;
  function isFetchCall(n) {
    if (!ts.isCallExpression(n)) return false;
    const f = n.expression;
    return ts.isIdentifier(f)
      ? f.text === 'fetch'
      : ts.isPropertyAccessExpression(f) &&
          f.name.text === 'fetch' &&
          ts.isIdentifier(f.expression) &&
          ['window', 'globalThis'].includes(f.expression.text);
  }
  function usesFetch(n) {
    if (ts.isFunctionLike(n)) return false;
    return isFetchCall(n) || !!ts.forEachChild(n, usesFetchChild);
  }
  function usesFetchChild(child) {
    return usesFetch(child) || undefined;
  }
  function visit(node, parentSymbol, parentScope) {
    const symbol = functionName(node) ?? parentSymbol;
    let lexical = parentScope;
    if (jsx && intrinsic(node)) {
      const attrs = annotations(node, ast, file, hash, symbol)
        .map(([n, v]) => ' ' + n + '={' + JSON.stringify(v) + '}')
        .join('');
      if (attrs) output.appendLeft(node.tagName.end, attrs);
    }
    if (ts.isFunctionLike(node) && node.body) {
      lexical = null;
      if (usesFetch(node.body)) {
        do {
          lexical = '__tcInteraction' + counter++;
        } while (src.includes(lexical));
      }
      const capture = lexical
        ? 'const ' + lexical + '=Reflect.get(globalThis,Symbol.for("tracecode.studio.context"))?.();'
        : '';
      const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast));
      const args = JSON.stringify([
        file,
        pos.line + 1,
        pos.character + 1,
        symbol ?? '<anonymous>',
        hash,
      ]);
      const call = 'Reflect.get(globalThis,Symbol.for("tracecode.studio.entry"))?.(' + args + ')';
      if (ts.isBlock(node.body)) {
        let at = node.body.getStart(ast) + 1;
        for (const s of node.body.statements) {
          if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression)) break;
          at = s.end;
        }
        output.appendLeft(at, ';' + capture + call + ';');
      } else {
        output.appendRight(
          node.body.getStart(ast),
          lexical ? '{' + capture + call + ';return (' : '(' + call + ',',
        );
        output.prependLeft(node.body.end, lexical ? ');}' : ')');
      }
    }
    if (lexical && isFetchCall(node)) {
      const f = node.expression,
        original = f.getText(ast);
      output.appendRight(
        f.getStart(ast),
        '(Reflect.get(globalThis,Symbol.for("tracecode.studio.bindFetch"))?.(' + lexical + ',',
      );
      output.appendLeft(f.end, ')??' + original + ')');
    }
    ts.forEachChild(node, (c) => visit(c, symbol, lexical));
  }
  visit(ast);
  return output.toString();
}
