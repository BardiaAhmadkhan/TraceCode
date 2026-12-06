import path from 'node:path';
import ts from 'typescript';
import MagicString from 'magic-string';

const posix = path.posix;
const origin = 'http://project.invalid';
const js = /\.(?:m?js|ts)$/i;
export const styleParameter = '__tracecode_stylesheet';
export function plainTypeScript(source, file) {
  const result = ts.transpileModule(source, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return result.diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error)
    ? null
    : result.outputText;
}
// Resolve only browser modules the snapshot can identify uniquely. Side-effect CSS imports
// use a real link so nested CSS URLs keep their stylesheet base and imports settle in order.
export function sourceModule(source, relative, root, files) {
  const ast = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) return null;
  const base = new URL('/' + relative.split('/').map(encodeURIComponent).join('/'), origin);
  const edits = new MagicString(source),
    dependencies = [];
  const nodes = [ast];
  while (nodes.length) {
    const n = nodes.pop();
    let literal;
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) literal = n.moduleSpecifier;
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression) && n.expression.text === 'require') return null;
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        literal = n.arguments[0];
        if (!literal) return null;
      }
    }
    if (
      ts.isPropertyAccessExpression(n) &&
      [
        'import.meta.env',
        'import.meta.hot',
        'import.meta.glob',
        'process.env',
        'module.exports',
      ].includes(n.getText(ast))
    )
      return null;
    if (literal) {
      if (!ts.isStringLiteralLike(literal) || !/^(?:\.{1,2}\/|\/(?!\/))/.test(literal.text))
        return null;
      let url, name;
      try {
        url = new URL(literal.text, base);
        name = decodeURIComponent(url.pathname).slice(1);
      } catch {
        return null;
      }
      if (
        url.origin !== origin ||
        url.search ||
        name.includes('\\') ||
        name.split('/').some((p) => !p || p.startsWith('.'))
      )
        return null;
      const present = (p) => files.has(posix.join(root, p));
      const style = /\.css$/i.test(name);
      if (style && (!ts.isImportDeclaration(n) || n.importClause || /\.module\.css$/i.test(name)))
        return null;
      let resolved = name;
      if (!present(name) && !posix.extname(name)) {
        const choices = ['.js', '.mjs', '.ts', '/index.js', '/index.mjs', '/index.ts']
          .map((end) => name + end)
          .filter(present);
        if (choices.length !== 1) return null;
        resolved = choices[0];
      } else if (!present(name)) return null;
      if (!style && (!js.test(resolved) || /\.d\.ts$/i.test(resolved))) return null;
      const pathname = '/' + resolved.split('/').map(encodeURIComponent).join('/');
      dependencies.push({ kind: style ? 'style' : 'script', url: pathname });
      if (style || resolved !== name)
        edits.overwrite(
          literal.getStart(ast),
          literal.end,
          JSON.stringify(pathname + (style ? '?' + styleParameter : '') + url.hash),
        );
    }
    ts.forEachChild(n, (child) => {
      nodes.push(child);
    });
  }
  return { source: edits.toString(), dependencies };
}
export const styleModule = [
  'const url=new URL(import.meta.url);url.search="";url.hash="";',
  'const link=document.createElement("link");link.rel="stylesheet";link.href=url.href;',
  'await new Promise((resolve,reject)=>{link.onload=resolve;link.onerror=()=>reject(Error("Stylesheet unavailable"));document.head.append(link);});',
].join('\n');
