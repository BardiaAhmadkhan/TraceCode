import path from 'node:path';
import ts from 'typescript';

const posix = path.posix;
const extensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];
export function importedSource(from, spec, exists) {
  if (!/^\.{1,2}\//.test(spec)) return;
  const name = posix.normalize(posix.join(posix.dirname(from), spec));
  if (name === '..' || name.startsWith('../')) return;
  if (exists(name) && /\.[cm]?[jt]sx?$/i.test(name)) return name;
  const candidates = /\.[cm]?js$/i.test(name)
    ? [name.replace(/js$/, 'ts'), name.replace(/js$/, 'tsx')]
    : extensions.flatMap((ext) => [name + ext, name + '/index' + ext]);
  const found = candidates.filter(exists);
  if (found.length === 1) return found[0];
}
// TypeScript binds names against captured modules only. No host resolution, plugins,
// compiler configuration, environment values or project code participates.
export function addressProgram(files) {
  const nodes = new Map();
  for (const [file, source] of files) {
    const name = '/' + file;
    const kind = /\.tsx$/i.test(file)
      ? ts.ScriptKind.TSX
      : /\.jsx$/i.test(file)
        ? ts.ScriptKind.JSX
        : /\.[cm]?ts$/i.test(file)
          ? ts.ScriptKind.TS
          : ts.ScriptKind.JS;
    nodes.set(name, ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, kind));
  }
  const options = {
    allowJs: true,
    noLib: true,
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleDetection: ts.ModuleDetectionKind.Force,
    target: ts.ScriptTarget.Latest,
  };
  const host = {
    getSourceFile: (n) => nodes.get(n),
    getDefaultLibFileName: () => '',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (n) => n,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (n) => nodes.has(n),
    readFile: (n) => nodes.get(n)?.text,
    resolveModuleNames: (names, from) =>
      names.map((spec) => {
        const resolved = importedSource(from, spec, (n) => nodes.has(n));
        return resolved ? { resolvedFileName: resolved, isExternalLibraryImport: false } : undefined;
      }),
  };
  const program = ts.createProgram([...nodes.keys()], options, host);
  return { nodes, checker: program.getTypeChecker() };
}

export function declarationOf(node, checker) {
  let sym = checker.getSymbolAtLocation(node);
  if (sym?.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  return sym?.declarations?.length === 1 ? sym.declarations[0] : undefined;
}
const constant = (decl) =>
  decl && ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const && decl.initializer;
function environment(node) {
  return /^(?:process\.env\.[A-Z_][A-Z_0-9]*|import\.meta\.env\.[A-Z_][A-Z_0-9]*)$/.test(
    node.getText(),
  );
}
// Keep only values common to both conditional branches. A variable path suffix
// can establish an HTTP prefix, but it can never supply a scheme, host or port.
export function addressValue(node, checker, { allowPrefix = false } = {}) {
  const visited = new Set(),
    evidence = new Set();
  let fuel = 80;
  function known(value, partial = false) {
    return String(value).length <= 1024 ? { value, partial } : null;
  }
  function suffix(left) {
    if (!allowPrefix || typeof left?.value !== 'string') return null;
    const m = /^(https?:\/\/[^/?#]+\/[^?#]*\/|https?:\/\/[^/?#]+\/)/.exec(left.value);
    if (!m || m[0] !== left.value) return null;
    return known(left.value, true);
  }
  function evaluate(n, depth) {
    if (!n || --fuel < 0 || depth > 16 || visited.has(n)) return null;
    if (ts.isStringLiteralLike(n)) return known(n.text);
    if (ts.isNumericLiteral(n)) return known(Number(n.text));
    const next = (child) => evaluate(child, depth + 1);
    if (
      ts.isParenthesizedExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isSatisfiesExpression(n) ||
      ts.isNonNullExpression(n) ||
      ts.isTypeAssertionExpression(n)
    )
      return next(n.expression);
    if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) {
      const decl = declarationOf(ts.isPropertyAccessExpression(n) ? n.name : n, checker);
      const init =
        constant(decl) ||
        (decl && ts.isExportAssignment(decl) && !decl.isExportEquals && decl.expression);
      if (!init) return null;
      // Property reads may resolve namespace exports; arbitrary mutable object properties cannot.
      visited.add(n);
      const result = next(init);
      visited.delete(n);
      if (result) evidence.add(decl.getSourceFile().fileName.slice(1));
      return result;
    }
    if (ts.isTemplateExpression(n)) {
      let value = n.head.text;
      for (const span of n.templateSpans) {
        const item = next(span.expression);
        if (!item) return suffix({ value });
        value += item.value;
        if (item.partial) return suffix({ value });
        value += span.literal.text;
        if (value.length > 1024) return null;
      }
      return known(value);
    }
    if (ts.isConditionalExpression(n)) {
      const a = next(n.whenTrue),
        b = next(n.whenFalse);
      return a && b && a.value === b.value && a.partial === b.partial ? a : null;
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (
        (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) &&
        environment(n.left)
      )
        return next(n.right);
      if (op !== ts.SyntaxKind.PlusToken) return null;
      const left = next(n.left);
      if (!left || left.partial) return left;
      const right = next(n.right);
      if (!right) return suffix(left);
      return known(left.value + right.value, right.partial);
    }
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'Number' &&
      !checker.getSymbolAtLocation(n.expression) &&
      n.arguments.length === 1
    ) {
      const value = next(n.arguments[0]);
      if (value && !value.partial && /^\d{1,5}$/.test(String(value.value)))
        return known(Number(value.value));
    }
    return null;
  }
  const result = evaluate(node, 0);
  return result ? { ...result, evidence: [...evidence].sort() } : null;
}
