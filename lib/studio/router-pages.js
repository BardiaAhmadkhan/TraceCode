// Read literal registrations from the app's own router. Opaque builders, guards,
// loaders and computed route names are never evaluated to discover a page.
import ts from 'typescript';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
const packages = new Set(['react-router', 'react-router-dom', 'vue-router', '@angular/router']);
const routers = new Set([
  'createBrowserRouter',
  'createHashRouter',
  'createRouter',
  'useRoutes',
  'provideRouter',
  'RouterModule',
]);
const sourceExt = /\.[cm]?[jt]sx?$/i;
const skip =
  /(?:^|\/)(?:node_modules|dist|build|out|coverage|tests?|__tests__|fixtures|examples|\.next|\.nuxt)(?:\/|$)|\.(?:spec|test|stories|d)\.[jt]sx?$/i;
const str = (n) => (n && ts.isStringLiteralLike(n) ? n.text : null);
function unwrap(n) {
  while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)))
    n = n.expression;
  return n;
}
function prop(obj, key) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return;
  const p = obj.properties.find((p) => p.name && p.name.text === key);
  if (p && ts.isPropertyAssignment(p)) return p.initializer;
  if (p && ts.isShorthandPropertyAssignment(p)) return p.name;
}
function joined(base, value) {
  if (
    typeof value !== 'string' ||
    value.length > 400 ||
    /[\\?#\u0000-\u001f]/.test(value) ||
    value.startsWith('//') ||
    value.split('/').some((s) => s === '.' || s === '..' || s.startsWith('.'))
  )
    return;
  return value.startsWith('/')
    ? value
    : ('/' + [base, value].filter(Boolean).join('/')).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
}
function declarations(source, file) {
  const ast = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx$/i.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const aliases = new Map(),
    bindings = new Map(),
    imports = new Map();
  for (const st of ast.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const pkg = st.moduleSpecifier.text,
        cl = st.importClause;
      if (!cl || cl.isTypeOnly) continue;
      if (cl.name) imports.set(cl.name.text, [pkg, 'default']);
      const b = cl.namedBindings;
      if (b && ts.isNamedImports(b))
        for (const el of b.elements) {
          if (el.isTypeOnly) continue;
          const n = el.propertyName?.text || el.name.text;
          imports.set(el.name.text, [pkg, n]);
          if (packages.has(pkg)) aliases.set(el.name.text, n);
        }
      if (b && ts.isNamespaceImport(b) && packages.has(pkg)) aliases.set(b.name.text, '*');
    } else if (ts.isVariableStatement(st) && st.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer) bindings.set(d.name.text, d.initializer);
    } else if (ts.isExportAssignment(st)) bindings.set('default', st.expression);
  }
  return { file, ast, aliases, bindings, imports };
}
export async function registeredPages(snapshot, dir, deps, owns = () => true) {
  if (![...packages].some((name) => deps.has(name))) return [];
  const all = [...snapshot.files.keys()].filter(
    (f) =>
      (!dir || f.startsWith(dir + '/')) &&
      owns(f) &&
      sourceExt.test(f) &&
      !skip.test(dir ? f.slice(dir.length + 1) : f),
  );
  // Demand-driven parsing. Start with conventional router/entry modules; referenced
  // local route tables share the same byte budget and cannot escape the application.
  all.sort((a, b) => priority(b) - priority(a) || a.localeCompare(b, 'en'));
  function priority(f) {
    return /(?:router|routes|routing)[/.\\-]/i.test(f)
      ? 2
      : /(?:^|\/)(?:main|app|index|entry)\.[jt]sx?$/i.test(f)
        ? 1
        : 0;
  }
  let bytes = 0;
  const cache = new Map(),
    rows = [];
  async function load(file, need = false) {
    if (cache.has(file)) return cache.get(file);
    const meta = snapshot.files.get(file);
    if (!meta || meta.size > 512 * 1024 || bytes + meta.size > 6 * 1024 * 1024) return;
    bytes += meta.size;
    const text = await readFile(path.join(snapshot.root, file), 'utf8');
    if (!need && !/(?:react-router|vue-router|@angular\/router)/.test(text)) return;
    const unit = declarations(text, file);
    cache.set(file, unit);
    return unit;
  }
  async function resolve(node, unit, depth = 0) {
    node = unwrap(node);
    if (!node || depth > 12) return null;
    if (!ts.isIdentifier(node)) return { node, unit };
    const binding = unit.bindings.get(node.text);
    if (binding) return resolve(binding, unit, depth + 1);
    const imp = unit.imports.get(node.text);
    if (!imp || !imp[0].startsWith('.')) return null;
    const base = path.posix
      .normalize(path.posix.join(path.posix.dirname(unit.file), imp[0]))
      .replace(/\.js$/, '');
    if (base.startsWith('../') || (dir && !base.startsWith(dir + '/'))) return null;
    const matches = [
      base,
      ...['.tsx', '.ts', '.jsx', '.js', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'].map(
        (ext) => base + ext,
      ),
    ].filter((f) => snapshot.files.has(f) && sourceExt.test(f));
    if (matches.length !== 1 || !owns(matches[0])) return null;
    const dep = await load(matches[0], true);
    return dep ? resolve(dep.bindings.get(imp[1]), dep, depth + 1) : null;
  }
  function add(route, unit, n, base, hash) {
    const actual = (base || '') + route;
    rows.push({
      path: hash === 'browser-base' ? (base || '/') + '#' + route : hash ? '/#' + actual : actual,
      file: unit.file,
      line: unit.ast.getLineAndCharacterOfPosition(n.getStart()).line + 1,
      pattern: /(?:[:*[\]])/.test(actual),
    });
  }
  async function array(node, unit, parent, base, hash, depth = 0) {
    const found = await resolve(node, unit);
    if (!found || !ts.isArrayLiteralExpression(found.node) || depth > 20) return;
    for (const el of found.node.elements) {
      const item = await resolve(el, found.unit);
      if (!item || !ts.isObjectLiteralExpression(item.node)) continue;
      const obj = item.node,
        p = prop(obj, 'path'),
        value = p ? str(unwrap(p)) : '';
      const route = joined(parent, value);
      if (route === undefined) continue;
      if (
        ['component', 'Component', 'element', 'lazy', 'loadComponent'].some((k) => prop(obj, k)) &&
        !prop(obj, 'redirectTo') &&
        !prop(obj, 'redirect')
      )
        add(route, item.unit, obj, base, hash);
      const children = prop(obj, 'children');
      if (children) await array(children, item.unit, route, base, hash, depth + 1);
    }
  }
  const imported = (exp, unit) =>
    ts.isIdentifier(exp)
      ? unit.aliases.get(exp.text)
      : ts.isPropertyAccessExpression(exp) && unit.aliases.get(exp.expression.getText(unit.ast)) === '*'
        ? exp.name.text
        : null;
  for (const file of all) {
    const unit = await load(file);
    if (!unit) continue;
    const work = [];
    function walk(n, parent = '', base = '', hash = false) {
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
        const opening = ts.isJsxElement(n) ? n.openingElement : n,
          type = imported(opening.tagName, unit);
        const attr = (key) => {
          const a = opening.attributes.properties.find(
            (a) => ts.isJsxAttribute(a) && a.name.text === key,
          );
          if (!a) return undefined;
          if (!a.initializer) return true;
          return str(ts.isJsxExpression(a.initializer) ? a.initializer.expression : a.initializer);
        };
        if (type === 'BrowserRouter' || type === 'HashRouter') {
          hash = type === 'HashRouter';
          const b = attr('basename');
          if (b !== undefined && typeof b !== 'string') return;
          base = (b || '').replace(/\/$/, '');
        }
        if (type === 'Route') {
          const raw = attr('path');
          if (raw !== undefined && typeof raw !== 'string') return;
          const route = joined(parent, raw ?? '');
          if (route === undefined) return;
          parent = route;
          if (
            attr('element') !== undefined ||
            attr('Component') !== undefined ||
            attr('index') === true
          )
            add(route, unit, n, base, hash);
        }
      }
      if (ts.isCallExpression(n) && n.arguments.length) {
        let kind = imported(n.expression, unit);
        if (
          ts.isPropertyAccessExpression(n.expression) &&
          imported(n.expression.expression, unit) === 'RouterModule' &&
          n.expression.name.text === 'forRoot'
        )
          kind = 'provideRouter';
        if (routers.has(kind) && kind !== 'RouterModule') {
          const first = n.arguments[0],
            options = n.arguments[1];
          const b = prop(options, 'basename');
          let prefix = b ? str(b) : '';
          if (prefix !== null) {
            let table = first,
              usesHash = kind === 'createHashRouter';
            if (kind === 'createRouter') {
              table = prop(first, 'routes');
              const history = prop(first, 'history');
              if (history && ts.isCallExpression(history)) {
                usesHash =
                  imported(history.expression, unit) === 'createWebHashHistory'
                    ? 'browser-base'
                    : false;
                if (history.arguments[0]) prefix = str(history.arguments[0]);
              }
            }
            if (prefix !== null)
              work.push(() => array(table, unit, '', prefix.replace(/\/$/, ''), usesHash));
          }
        }
      }
      ts.forEachChild(n, (c) => walk(c, parent, base, hash));
    }
    if (unit.aliases.size) {
      walk(unit.ast);
      for (const action of work) await action();
    }
  }
  return rows;
}
