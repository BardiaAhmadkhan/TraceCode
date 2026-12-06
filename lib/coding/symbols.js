import path from 'node:path';
import { typeScript } from './typescript.js';
import { verifiedText } from './files.js';

const script = /\.(?:[cm]?[jt]sx?)$/i;
const virtual = '/tracecode/';
export function declarations(snapshot, seeds, note, related = true, capture) {
  const roots = [...new Set(seeds.map((s) => s.file).filter((f) => script.test(f)))];
  if (!roots.length) return [];
  const ts = typeScript();
  const modules = new Map(),
    options = {
      allowJs: true,
      noLib: true,
      noEmit: true,
      jsx: ts.JsxEmit.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      module: ts.ModuleKind.ESNext,
    };
  let bytes = 0;
  function load(name) {
    if (!name.startsWith(virtual) || !script.test(name)) return;
    if (modules.has(name)) return modules.get(name);
    const rel = name.slice(virtual.length),
      meta = snapshot.files.get(rel);
    if (!meta) return;
    if (modules.size >= 64 || meta.size > 512 * 1024 || bytes + meta.size > 6 * 1024 * 1024) {
      note('The static dependency analysis reached its file or size limit.');
      return;
    }
    try {
      const text = verifiedText(snapshot.origin, rel, meta.hash);
      if (capture?.files.has(rel) && capture.files.get(rel).hash !== meta.hash && !roots.includes(rel))
        note('Checked the updated dependency in the working folder: ' + rel);
      const ast = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
      modules.set(name, ast);
      bytes += meta.size;
      return ast;
    } catch {
      note('Withheld changed or unreadable dependency: ' + rel);
    }
  }
  const resolver = {
    fileExists: (name) => name.startsWith(virtual) && snapshot.files.has(name.slice(virtual.length)),
    readFile: (name) => load(name)?.text,
    directoryExists: (name) => name === '/tracecode' || name.startsWith(virtual),
    getCurrentDirectory: () => '/tracecode',
    realpath: (p) => p,
  };
  const host = {
    ...resolver,
    getSourceFile: load,
    getDefaultLibFileName: () => '',
    writeFile: () => {},
    getDirectories: () => [],
    getCanonicalFileName: (n) => n,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    resolveModuleNames: (names, from) =>
      names.map((spec) =>
        related &&
        spec.startsWith('.') &&
        path.posix.resolve(path.posix.dirname(from), spec).startsWith(virtual)
          ? ts.resolveModuleName(spec, from, options, resolver).resolvedModule
          : undefined,
      ),
  };
  const program = ts.createProgram(
    roots.map((f) => virtual + f),
    options,
    host,
  );
  const result = [],
    queue = [],
    visited = new Set();
  const line = (ast, pos) => ast.getLineAndCharacterOfPosition(pos).line + 1;
  function extent(ast, node, anchor, reason, depth, follow = true) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isVariableDeclarationList(node.parent) &&
      ts.isVariableStatement(node.parent.parent)
    )
      node = node.parent.parent;
    const file = ast.fileName.slice(virtual.length),
      first = line(ast, node.getStart(ast)),
      last = line(ast, Math.max(node.getStart(ast), node.end - 1));
    const key = file + '#' + node.pos + ',' + node.end;
    result.push({ file, first, last, anchor: anchor || first, reason, depth });
    if (follow && !visited.has(key) && depth < 2) {
      visited.add(key);
      queue.push({ node, ast, depth });
    }
  }
  for (const seed of seeds) {
    const ast = modules.get(virtual + seed.file);
    if (!ast) continue;
    const starts = ast.getLineStarts(),
      start = starts[seed.anchor - 1];
    if (start === undefined) continue;
    const end = starts[seed.anchor] ?? ast.end,
      pos = Math.min(
        Math.max(start, end - 1),
        start + (seed.column ? seed.column - 1 : Math.max(0, ast.text.slice(start, end).search(/\S/))),
      );
    let child = ast,
      boundary;
    while (child) {
      if ((ts.isFunctionLike(child) && child.body) || child.parent === ast) boundary = child;
      child = ts.forEachChild(child, (n) => (n.getStart(ast) <= pos && pos < n.end ? n : undefined));
    }
    if (boundary && !ts.isSourceFile(boundary))
      extent(ast, boundary, seed.anchor, seed.reason, seed.depth ?? 0, seed.follow !== false);
  }
  if (!related) return result;
  const checker = program.getTypeChecker(),
    links = new Set();
  let visits = 0;
  for (let i = 0; i < queue.length; i++) {
    const { node, depth } = queue[i];
    const walk = (n) => {
      if (++visits > 40000 || result.length >= 768) return;
      if (
        ts.isIdentifier(n) &&
        !(
          n.parent?.name === n &&
          !ts.isPropertyAccessExpression(n.parent) &&
          !ts.isShorthandPropertyAssignment(n.parent)
        )
      ) {
        let sym = checker.getSymbolAtLocation(n);
        const aliases = new Set();
        while (sym && sym.flags & ts.SymbolFlags.Alias && !aliases.has(sym)) {
          aliases.add(sym);
          for (const decl of sym.declarations ?? []) {
            let stmt = decl;
            while (stmt.parent && !ts.isSourceFile(stmt.parent)) stmt = stmt.parent;
            if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
            const ast = stmt.getSourceFile(),
              key = ast.fileName + ':binding:' + stmt.pos;
            if (!links.has(key) && ast.fileName.startsWith(virtual)) {
              links.add(key);
              extent(
                ast,
                stmt,
                0,
                ts.isImportDeclaration(stmt) ? 'Import binding' : 'Re-export binding',
                depth + 1,
                false,
              );
            }
          }
          sym = checker.getImmediateAliasedSymbol(sym);
        }
        for (const d of sym?.declarations ?? []) {
          if (!(
            ts.isFunctionDeclaration(d) ||
            ts.isMethodDeclaration(d) ||
            ts.isClassDeclaration(d) ||
            ts.isInterfaceDeclaration(d) ||
            ts.isTypeAliasDeclaration(d) ||
            ts.isEnumDeclaration(d) ||
            ts.isVariableDeclaration(d)
          ))
            continue;
          if (ts.isVariableDeclaration(d) && !ts.isSourceFile(d.parent?.parent?.parent)) continue;
          const ast = d.getSourceFile();
          if (!ast.fileName.startsWith(virtual)) continue;
          if (ast === n.getSourceFile() && d.pos >= node.pos && d.end <= node.end) continue;
          const key = ast.fileName + ':' + d.pos + ':' + d.end;
          if (links.has(key)) continue;
          links.add(key);
          extent(ast, d, 0, 'Static reference · ' + n.text, depth + 1);
        }
      }
      ts.forEachChild(n, walk);
    };
    if (visits > 40000 || result.length >= 768) {
      note('The static dependency analysis reached its symbol limit.');
      break;
    }
    walk(node);
  }
  return result;
}
