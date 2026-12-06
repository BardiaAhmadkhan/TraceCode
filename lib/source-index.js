import { createRequire } from 'node:module';
import { syntaxFunctionName } from '../sdk/syntax-name.js';

const require = createRequire(import.meta.url);
let compiler;

// Store symbol transitions, not compiler nodes. Lexical scopes are nested intervals
// with an inclusive start and exclusive end. Closing a nested scope restores its parent.
export function buildSourceIndex(file, content) {
  compiler ??= require('typescript');
  const ast = compiler.createSourceFile(file, content, compiler.ScriptTarget.Latest, true);
  const positions = [],
    symbols = [],
    stack = [{ node: ast, scope: undefined }];
  function boundary(position, scope) {
    if (positions.at(-1) === position) {
      symbols[symbols.length - 1] = scope;
      return;
    }
    if (symbols.at(-1) !== scope) {
      positions.push(position);
      symbols.push(scope);
    }
  }
  while (stack.length) {
    const step = stack.pop();
    if (!step.node) {
      boundary(step.end, step.scope);
      continue;
    }
    const node = step.node,
      name = syntaxFunctionName(compiler, node);
    let scope = step.scope;
    if (name) {
      const start = node.getStart(ast);
      if (start < node.end) {
        boundary(start, name);
        stack.push({ end: node.end, scope });
        scope = name;
      }
    }
    const children = [];
    compiler.forEachChild(node, (child) => {
      children.push(child);
    });
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], scope });
  }
  return { lineStarts: ast.getLineStarts(), positions, symbols };
}

export function symbolAt(index, line, columnOffset) {
  const start = index.lineStarts[line - 1];
  if (start === undefined) return undefined;
  const offset = start + columnOffset;
  let lo = 0,
    hi = index.positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (index.positions[mid] <= offset) lo = mid + 1;
    else hi = mid;
  }
  return index.symbols[lo - 1];
}
