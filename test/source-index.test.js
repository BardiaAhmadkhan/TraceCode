import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { functionName } from '../sdk/jsx.js';
import { buildSourceIndex, symbolAt } from '../lib/source-index.js';
import { Sources } from '../lib/sources.js';
import { workspace } from './fixtures.js';

test('binary scope lookup agrees at every character with an independent AST walk across nested scopes, trivia and Unicode lines', () => {
  const content = [
    '// file header',
    'export function outer(x: string) {',
    '  const inner = (y: string) => {',
    '    return { render() { return <div>{y}</div> } };',
    '  };',
    '  return inner(x);',
    '}',
    'const tool = { start: async () => 1, stop() { return 2; } };',
    'class Desk { get size() { return 3; } execute() { return (() => 4)(); } }',
    'const after = () => { return "é🐱"; };',
    '',
  ]
    .join('\r\n')
    .replace('const tool', '\u2028const tool');
  const ast = ts.createSourceFile('scope.tsx', content, ts.ScriptTarget.Latest, true),
    index = buildSourceIndex('scope.tsx', content);
  assert.ok(index.positions.every((v, i) => !i || v > index.positions[i - 1]));
  assert.equal(index.positions.length, index.symbols.length);
  for (let pos = 0; pos <= content.length; pos++) {
    let expected;
    function visit(n) {
      if (pos < n.getFullStart() || pos >= n.end) return;
      const name = functionName(n);
      if (name && pos >= n.getStart(ast)) expected = name;
      ts.forEachChild(n, visit);
    }
    visit(ast);
    const loc = ast.getLineAndCharacterOfPosition(pos);
    assert.equal(symbolAt(index, loc.line + 1, loc.character), expected, 'offset ' + pos);
  }
});

test('archive readers can start without loading a TypeScript compiler', () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const script =
    "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);await import('./lib/store.js');console.log(Boolean(require.cache[require.resolve('typescript')]));";
  assert.equal(
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim(),
    'false',
  );
});

test('canonical file lookup handles real directory aliases and keeps source evidence inside the checkout', (t) => {
  const files = workspace(t),
    other = workspace(t);
  files.write('src/price.ts', 'export function inside(){return 1;}');
  other.write('price.ts', 'export function unrelated(){return 2;}');
  const local = path.join(files.root, 'local-src'),
    outside = path.join(files.root, 'sibling-src');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(path.join(files.root, 'src'), local, type);
  symlinkSync(other.root, outside, type);
  try {
    const sources = new Sources(files.root);
    assert.equal(sources.locate({ file: 'local-src/price.ts', line: 1, column: 22 }).symbol, 'inside');
    const ref = sources.locate({ file: 'sibling-src/price.ts', line: 1, column: 22 });
    assert.equal(ref.verification, 'unavailable');
    assert.equal(sources.excerpt(ref).lines, undefined);
  } finally {
    unlinkSync(local);
    unlinkSync(outside);
  }
});
