import ts from 'typescript';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { syntaxFunctionName } from './syntax-name.js';

export function functionName(node) {
  return syntaxFunctionName(ts, node);
}

export function sourceFileName(root, filename) {
  const file = path.relative(root, filename).split(path.sep).join('/');
  return !file ||
    path.isAbsolute(file) ||
    file.startsWith('../') ||
    file.split('/').includes('node_modules')
    ? null
    : file;
}
export function intrinsic(node) {
  return (
    (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
    ts.isIdentifier(node.tagName) &&
    /^[a-z]/.test(node.tagName.text)
  );
}
export function annotations(node, source, file, hash, symbol) {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  const values = { file, line: String(line + 1), column: String(character + 1), symbol, hash };
  const authored = new Set(
    node.attributes.properties.filter(ts.isJsxAttribute).map((attr) => attr.name.getText(source)),
  );
  return Object.entries(values).flatMap(([key, value]) => {
    const name = 'data-tracecode-' + key;
    return value && !authored.has(name) ? [[name, value]] : [];
  });
}

export function tracecodeJsx({ root = process.cwd() } = {}) {
  return (context) => (source) => {
    const file = sourceFileName(root, source.fileName);
    if (!file) return source;
    const hash = createHash('sha256').update(source.text).digest('hex');
    const factory = context.factory;
    function visit(node, enclosing) {
      const symbol = functionName(node) ?? enclosing;
      if (intrinsic(node)) {
        const extra = annotations(node, source, file, hash, symbol).map(([name, value]) =>
          factory.createJsxAttribute(
            factory.createIdentifier(name),
            factory.createStringLiteral(value),
          ),
        );
        const children = ts.visitNodes(node.attributes.properties, (child) => visit(child, symbol));
        const attrs = factory.updateJsxAttributes(node.attributes, [...extra, ...children]);
        return ts.isJsxOpeningElement(node)
          ? factory.updateJsxOpeningElement(node, node.tagName, node.typeArguments, attrs)
          : factory.updateJsxSelfClosingElement(node, node.tagName, node.typeArguments, attrs);
      }
      return ts.visitEachChild(node, (child) => visit(child, symbol), context);
    }
    return visit(source, undefined);
  };
}
