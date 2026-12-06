import { createRequire } from 'node:module';
const load = createRequire(import.meta.url);
const kinds = {
  fs: {
    writeFile: 'output',
    appendFile: 'output',
    createWriteStream: 'output',
    copyFile: 'replace',
    rename: 'replace',
    chmod: 'replace',
    truncate: 'replace',
    unlink: 'remove',
    rm: 'remove',
    rmdir: 'remove',
    mkdir: 'output',
  },
  child_process: { spawn: 'process', exec: 'process', fork: 'process', execFile: 'process' },
  http: { request: 'network', get: 'network', createServer: 'network' },
  https: { request: 'network', get: 'network', createServer: 'network' },
  net: { connect: 'network', createConnection: 'network', createServer: 'network' },
  tls: { connect: 'network' },
};
// Positive evidence for the consent card. Ambiguous bindings retain the existing
// unknown-program assessment. This pass cannot authorize execution.
export function javascriptEffects(source) {
  if (typeof source !== 'string' || source.length > 32768) return [];
  const ts = load('typescript'),
    ast = ts.createSourceFile('action.js', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) return [];
  const defs = new Map(),
    shadow = new Set(),
    findings = [];
  let budget = 14000;
  function bind(id, value) {
    if (defs.has(id)) shadow.add(id);
    defs.set(id, value);
  }
  function imported(n) {
    if (
      !n ||
      !ts.isCallExpression(n) ||
      !ts.isIdentifier(n.expression) ||
      n.expression.text !== 'require' ||
      n.arguments.length !== 1 ||
      !ts.isStringLiteral(n.arguments[0])
    )
      return null;
    const mod = n.arguments[0].text.replace(/^node:/, '').replace(/^fs\/promises$/, 'fs');
    return Object.hasOwn(kinds, mod) ? { mod } : null;
  }
  function defsOf(n) {
    if (--budget < 0) return;
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) {
      const mod = imported(n.initializer);
      if (ts.isIdentifier(n.name)) bind(n.name.text, mod);
      if (ts.isObjectBindingPattern(n.name))
        for (const item of n.name.elements)
          if (ts.isIdentifier(item.name))
            bind(
              item.name.text,
              mod ? { ...mod, member: (item.propertyName ?? item.name).text } : null,
            );
    }
    if (ts.isFunctionDeclaration(n) && n.name) bind(n.name.text, null);
    ts.forEachChild(n, defsOf);
  }
  function receiver(n) {
    if (ts.isIdentifier(n)) return shadow.has(n.text) ? null : defs.get(n.text);
    if (ts.isPropertyAccessExpression(n)) {
      const base = receiver(n.expression);
      if (base && !base.member)
        return n.name.text === 'promises' && base.mod === 'fs'
          ? base
          : { ...base, member: n.name.text };
    }
    return imported(n);
  }
  function calls(n) {
    if (--budget < 0) return;
    if (ts.isCallExpression(n)) {
      const ref = receiver(n.expression);
      const key = ref?.member?.replace(/Sync$/, '');
      const effect = key
        ? Object.hasOwn(kinds[ref.mod], key)
          ? kinds[ref.mod][key]
          : null
        : ts.isIdentifier(n.expression) && n.expression.text === 'fetch' && !defs.has('fetch')
          ? 'network'
          : null;
      if (effect)
        findings.push({ effect, line: ast.getLineAndCharacterOfPosition(n.getStart(ast)).line + 1 });
    }
    ts.forEachChild(n, calls);
  }
  defsOf(ast);
  if (budget > 0 && !defs.has('require')) calls(ast);
  return findings;
}
