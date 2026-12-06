import ts from 'typescript';

// A package's main field names its import entry. Detect a program effect outside
// function bodies before using that file as an application command.
export function nodeEntry(code, file) {
  const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  let starts = false,
    listener = false;
  function visit(n) {
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
    if (
      ts.isIfStatement(n) &&
      /^(?:require\.main\s*===?\s*module|module\s*===?\s*require\.main|import\.meta\.main|import\.meta\.url\s*===?\s*.*process\.argv)/.test(
        n.expression.getText(ast),
      )
    )
      starts = true;
    if (ts.isCallExpression(n)) {
      const target = n.expression;
      if (ts.isPropertyAccessExpression(target) && target.name.text === 'listen') listener = true;
      if (
        /^(?:main|bootstrap|run|start|console\.(?:log|info|error)|process\.(?:stdout|stderr)\.write)$/.test(
          target.getText(ast),
        )
      )
        starts = true;
      if (ts.isParenthesizedExpression(target) && ts.isFunctionLike(target.expression)) starts = true;
    }
    ts.forEachChild(n, visit);
  }
  visit(ast);
  return { program: starts || listener || /^#![^\r\n]*\bnode\b/.test(code), listener };
}
