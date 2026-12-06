import MagicString from 'magic-string';
import ts from 'typescript';
import { publicPackage } from './guest/package-address.js';

const publisher = /(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/i;
export function packageModuleImports(code, origin) {
  if (!publisher.test(code) || !/\b(?:import|export)\b/.test(code)) return code;
  const ast = ts.createSourceFile('preview.mjs', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (ast.parseDiagnostics.length) return code;
  let output;
  function visit(node) {
    let spec;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      spec = node.arguments[0];
    if (spec && (ts.isStringLiteral(spec) || ts.isNoSubstitutionTemplateLiteral(spec))) {
      const ref = publicPackage(spec.text);
      if (ref && (ref.defaultProvider || (ref.file && !ref.file.endsWith('/')))) {
        output ??= new MagicString(code);
        output.overwrite(spec.getStart(ast), spec.end, JSON.stringify(origin + ref.path));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return output?.toString() ?? code;
}

export function packageImportMap(code, origin) {
  if (!publisher.test(code) || code.length > 256 * 1024) return code;
  let map;
  try {
    map = JSON.parse(code);
  } catch {
    return code;
  }
  if (!map || Array.isArray(map) || typeof map !== 'object') return code;
  let changed = false;
  const replace = (value) => {
    const ref = publicPackage(value);
    if (!ref) return value;
    changed = true;
    return origin + ref.path;
  };
  const entries = (obj, mapper) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [replace(k), mapper(v)]));
  };
  // Preserve null blockers, unrelated map entries, scoped mappings and integrity keys.
  if (map.imports) map.imports = entries(map.imports, replace);
  if (map.scopes) map.scopes = entries(map.scopes, (sub) => entries(sub, replace));
  if (map.integrity) map.integrity = entries(map.integrity, (s) => s);
  return changed ? JSON.stringify(map).replaceAll('<', '\\u003c') : code;
}
