export function syntaxFunctionName(ts, node) {
  if (!ts.isFunctionLike(node)) return undefined;
  const parent = node.parent;
  if (node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) return node.name.text;
  if (
    parent &&
    (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) &&
    ts.isIdentifier(parent.name)
  )
    return parent.name.text;
}
