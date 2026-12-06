import path from 'node:path';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { pageAddress } from './page-address.js';

const ignored =
  /(?:^|\/)(?:tests?|fixtures|examples|node_modules|vendor|dist|build|bin|obj|__pycache__)(?:\/|$)/i;
function destination(value, file, line) {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.length > 400 ||
    /[\\?#\u0000-\u001f]/.test(value)
  )
    return null;
  const pattern = /(?:<[\w:]+>|\{[^{}]+\}|(?:^|\/):\w+|\*)/.test(value);
  return pattern || pageAddress(value) ? { path: value, file, line, pattern } : null;
}
function pythonPages(source, file) {
  if (!/^\s*from (?:flask|fastapi) import /m.test(source)) return [];
  const roots = new Set(
    [...source.matchAll(/^(\w+)\s*(?::[^=\n]+)?=\s*(?:Flask|FastAPI)\s*\(/gm)].map((m) => m[1]),
  );
  const rows = [],
    lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = /^@(\w+)\.(get|route|api_route)\(\s*(['"])(\/[^'"]*)\3(.*?)\)\s*(?:#.*)?$/.exec(
      lines[i],
    );
    if (!match || !roots.has(match[1])) continue;
    if (
      match[4].includes('\\') ||
      (/\bmethods\s*=/.test(match[5]) && !/\bmethods\s*=\s*[\[(][^\])]*['"]GET['"]/.test(match[5]))
    )
      continue;
    let fn = i + 1;
    while (fn < lines.length && lines[fn].startsWith('@')) fn++;
    if (!/^(?:async\s+)?def\s+\w+\s*\(/.test(lines[fn] || '')) continue;
    let end = fn + 1;
    while (end < lines.length && end - fn < 180 && (!lines[end].trim() || /^\s/.test(lines[end])))
      end++;
    const body = lines.slice(fn, end).join('\n');
    if (
      !/\bresponse_class\s*=\s*HTMLResponse\b/.test(match[5]) &&
      !/\b(?:render_template|TemplateResponse|HTMLResponse)\s*\(/.test(body)
    )
      continue;
    rows.push(destination(match[4], file, i + 1));
  }
  return rows.filter(Boolean);
}
function expressPages(source, file) {
  if (!/(?:from\s*|require\(\s*)['"]express['"]/.test(source)) return [];
  const factories = new Set(
    [
      ...source.matchAll(
        /\bimport\s+(\w+)\s+from\s*['"]express['"]|\b(?:const|let)\s+(\w+)\s*=\s*require\(\s*['"]express['"]\s*\)/g,
      ),
    ].map((m) => m[1] || m[2]),
  );
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true),
    apps = new Set(),
    handlers = new Map(),
    rows = [];
  for (const statement of ast.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name)
      handlers.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement))
      for (const d of statement.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        if (
          ts.isCallExpression(d.initializer) &&
          ts.isIdentifier(d.initializer.expression) &&
          factories.has(d.initializer.expression.text)
        )
          apps.add(d.name.text);
        if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
          handlers.set(d.name.text, d.initializer);
      }
  }
  for (const statement of ast.statements) {
    const call = ts.isExpressionStatement(statement) && statement.expression;
    if (
      !call ||
      !ts.isCallExpression(call) ||
      !ts.isPropertyAccessExpression(call.expression) ||
      call.expression.name.text !== 'get' ||
      !apps.has(call.expression.expression.getText(ast))
    )
      continue;
    const [route, ...callbacks] = call.arguments;
    if (!route || !ts.isStringLiteralLike(route) || !callbacks.length) continue;
    const last = callbacks.at(-1),
      handler = ts.isIdentifier(last) ? handlers.get(last.text) : last;
    if (!handler) continue;
    const text = handler.getText(ast);
    if (
      !/\.\s*render\s*\(|\.\s*sendFile\s*\([^;\n]*\.html?['"]|\.\s*(?:type|contentType)\s*\(\s*['"](?:text\/)?html['"]/.test(
        text,
      )
    )
      continue;
    const entry = destination(
      route.text,
      file,
      ast.getLineAndCharacterOfPosition(call.getStart()).line + 1,
    );
    if (entry) rows.push(entry);
  }
  return rows;
}
export async function serverDocumentPages(snapshot, dir, deps, owns) {
  const rows = [];
  let available = 4 * 1024 * 1024;
  const files = [...snapshot.files.keys()].filter(
    (f) =>
      (!dir || f.startsWith(dir + '/')) && owns(f) && !ignored.test(dir ? f.slice(dir.length + 1) : f),
  );
  const sources = files.filter(
    (f) =>
      f.endsWith('.py') ||
      (deps?.has('express') && /\.[cm]?[jt]s$/.test(f)) ||
      /(?:^|\/)routes\/web\.php$/.test(f) ||
      /(?:^|\/)Pages\/.+\.cshtml$/i.test(f),
  );
  sources.sort(
    (a, b) =>
      Number(/(?:server|app|main|views|routes|web)\.[\w]+$/.test(b)) -
        Number(/(?:server|app|main|views|routes|web)\.[\w]+$/.test(a)) || a.localeCompare(b, 'en'),
  );
  for (const file of sources) {
    const size = snapshot.files.get(file).size;
    if (size > 384 * 1024 || size > available) continue;
    available -= size;
    const text = await readFile(path.join(snapshot.root, file), 'utf8');
    if (file.endsWith('.py')) rows.push(...pythonPages(text, file));
    else if (file.endsWith('.php')) {
      // A Laravel middleware/routing group can supply a prefix or a domain. Only
      // unconditional standalone view routes can be located from this file alone.
      if (/\b(?:prefix|domain|group)\s*\(/.test(text)) continue;
      for (const m of text.matchAll(/^\s*Route::view\(\s*(['"])(\/[^'"]*)\1\s*,\s*['"][^'"]+['"]/gm)) {
        const item = destination(m[2], file, text.slice(0, m.index).split('\n').length);
        if (item) rows.push(item);
      }
    } else if (file.endsWith('.cshtml')) {
      const m = /^\uFEFF?\s*@page(?:[ \t]+"([^"\r\n]*)")?[ \t]*(?:\r?\n|$)/.exec(text);
      const rel = file.slice(dir ? dir.length + 1 : 0);
      if (!m || !/^Pages\//i.test(rel)) continue;
      const base = '/' + rel.slice(6, -7).replace(/(?:^|\/)Index$/i, '');
      const value = m[1]?.startsWith('/')
        ? m[1]
        : [base.replace(/\/$/, ''), m[1]].filter(Boolean).join('/') || '/';
      const item = destination(value, file, 1);
      if (item) rows.push(item);
    } else rows.push(...expressPages(text, file));
  }
  return rows;
}
