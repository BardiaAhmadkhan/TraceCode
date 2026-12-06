import { createHash } from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';
import MagicString from 'magic-string';
import { annotations, functionName, intrinsic, sourceFileName } from './jsx.js';

export function tracecode({ root, includeBuild = false } = {}) {
  let projectRoot;
  return {
    name: 'tracecode:jsx-source',
    enforce: 'pre',
    apply: (_config, env) => env.command === 'serve' || includeBuild,
    configResolved(config) {
      projectRoot = path.resolve(root ?? config.root);
    },
    transform(content, id) {
      const filename = id.split('?')[0];
      if (id.includes('\0') || !/\.[jt]sx$/i.test(filename)) return null;
      const file = sourceFileName(projectRoot, filename);
      if (!file) return null;
      const ast = ts.createSourceFile(
        filename,
        content,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const hash = createHash('sha256').update(content).digest('hex');
      const output = new MagicString(content);
      function visit(node, enclosing) {
        const symbol = functionName(node) ?? enclosing;
        if (intrinsic(node)) {
          const attrs = annotations(node, ast, file, hash, symbol);
          const serialized = attrs
            .map(([name, value]) => ' ' + name + '={' + JSON.stringify(value) + '}')
            .join('');
          if (serialized) output.appendLeft(node.tagName.end, serialized);
        }
        ts.forEachChild(node, (child) => visit(child, symbol));
      }
      visit(ast, undefined);
      if (!output.hasChanged()) return null;
      return {
        code: output.toString(),
        map: output.generateMap({ source: filename, includeContent: true, hires: true }),
      };
    },
  };
}
