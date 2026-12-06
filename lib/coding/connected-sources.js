import path from 'node:path';
import { parse } from 'parse5';
import { createRequire } from 'node:module';
import { maskedText } from '../security/credentials.js';
import { verifiedText } from './files.js';

const require = createRequire(import.meta.url);
const keepBehavior =
  /\b(?:preserve|retain|still|unchanged|as before|same behavio[u]?r|without changing|event handler|when (?:I|we|you|someone|the user) (?:click|press|choose))\b/i;
const contracts =
  /\b(?:receives?|accepts?|returns?|expects?|requires?|arguments?|parameters?|callbacks?|contracts?|must|emits?)\b/i;
const scriptFile = /\.(?:[cm]?[jt]sx?)$/i;
const controlTags = new Set([
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'summary',
  'option',
  'label',
]);
const browserOrigin = 'https://project.invalid';

// Only follow links a browser would load from this project. The verified snapshot
// supplies every byte, including the contract and the script declaring the listener.
function localScripts(html, seed) {
  const url = new URL('/' + seed.file.split('/').map(encodeURIComponent).join('/'), browserOrigin);
  let base = url,
    hasBase = false;
  const controls = [],
    scripts = [],
    ids = new Map();
  const pending = [parse(html, { sourceCodeLocationInfo: true })];
  for (let n = 0; pending.length; n++) {
    if (n >= 24000) return null;
    const node = pending.pop(),
      loc = node.sourceCodeLocation?.startTag;
    const attr = (k) => node.attrs?.find((a) => a.name === k)?.value;
    if (node.tagName === 'template' || node.tagName === 'noscript') continue;
    if (node.tagName === 'base' && !hasBase && attr('href') !== undefined) {
      hasBase = true;
      try {
        base = new URL(attr('href'), url);
      } catch {
        return null;
      }
    }
    if (
      node.tagName === 'script' &&
      attr('src') &&
      /^(?:|module|(?:application|text)\/(?:java|ecma)script)$/i.test((attr('type') ?? '').trim())
    )
      scripts.push(attr('src'));
    const id = attr('id');
    if (id) ids.set(id, (ids.get(id) ?? 0) + 1);
    if (
      id &&
      loc &&
      loc.startLine <= seed.anchor &&
      seed.anchor <= loc.endLine &&
      (controlTags.has(node.tagName) || attr('role') || attr('tabindex')) &&
      (!seed.column ||
        ((seed.anchor !== loc.startLine || seed.column >= loc.startCol) &&
          (seed.anchor !== loc.endLine || seed.column <= loc.endCol)))
    )
      controls.push(id);
    for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
  if (controls.length !== 1 || ids.get(controls[0]) !== 1 || scripts.length > 24) return null;
  const files = new Set();
  for (const src of scripts) {
    try {
      const ref = new URL(src, base);
      if (
        ref.origin !== browserOrigin ||
        ref.username ||
        ref.password ||
        /%(?:2f|5c)/i.test(ref.pathname)
      )
        continue;
      const file = decodeURIComponent(ref.pathname.slice(1));
      if (scriptFile.test(file)) files.add(file);
    } catch {
      /* An invalid script URL cannot establish a local edge. */
    }
  }
  return { id: controls[0], files };
}

function listenerLines(file, code, id) {
  const ts = require('typescript');
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true),
    calls = [],
    bindings = new Map(),
    changed = new Set();
  let visited = 0,
    shadowed = false;
  function target(n) {
    if (!n || !ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return false;
    const e = n.expression,
      arg = n.arguments[0];
    if (
      !ts.isIdentifier(e.expression) ||
      e.expression.text !== 'document' ||
      !arg ||
      !ts.isStringLiteralLike(arg)
    )
      return false;
    return (
      (e.name.text === 'getElementById' && arg.text === id) ||
      (e.name.text === 'querySelector' && arg.text === '#' + id)
    );
  }
  function scope(n) {
    while (n && !ts.isBlock(n) && !ts.isSourceFile(n)) n = n.parent;
    return n;
  }
  const pending = [tree];
  while (pending.length) {
    if (++visited > 32000) return [];
    const n = pending.pop();
    if (
      (ts.isParameter(n) ||
        ts.isVariableDeclaration(n) ||
        ts.isBindingElement(n) ||
        ts.isFunctionDeclaration(n) ||
        ts.isImportClause(n) ||
        ts.isImportSpecifier(n)) &&
      n.name
    ) {
      if (n.name.text === 'document') shadowed = true;
      if (ts.isIdentifier(n.name)) {
        if (bindings.has(n.name.text)) changed.add(n.name.text);
        bindings.set(
          n.name.text,
          ts.isVariableDeclaration(n) && target(n.initializer) ? { scope: scope(n), end: n.end } : null,
        );
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      ts.isIdentifier(n.left)
    )
      changed.add(n.left.text);
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'addEventListener' &&
      n.arguments.length >= 2
    )
      calls.push(n.expression);
    else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(n.left) &&
      /^on[a-z]+$/i.test(n.left.name.text)
    )
      calls.push(n.left);
    ts.forEachChild(n, (c) => {
      pending.push(c);
    });
  }
  if (shadowed) return [];
  return calls
    .filter((c) => {
      if (target(c.expression)) return true;
      if (!ts.isIdentifier(c.expression) || changed.has(c.expression.text)) return false;
      const b = bindings.get(c.expression.text);
      if (!b || c.pos < b.end) return false;
      for (let n = c; n; n = n.parent) if (n === b.scope) return true;
      return false;
    })
    .map((c) => tree.getLineAndCharacterOfPosition(c.getStart(tree)).line + 1)
    .sort((a, b) => a - b);
}

const declarations =
  /^\s*(?:(?:export|default|async|public|private|protected|static|pub|final|open)\s+)*(?:(?:function|def|func|fn|fun|class|interface|struct|trait)\s+([A-Za-z_$][\w$]{2,})|(?:const|let)\s+([A-Za-z_$][\w$]{2,})\s*=\s*(?:async\s+)?(?:function|\([^)]*\)\s*=>))/gm;
function nearestContract(file, text, snapshot, read) {
  const names = new Set();
  for (const m of text.matchAll(declarations)) {
    names.add(m[1] ?? m[2]);
    if (names.size === 32) break;
  }
  if (!names.size) return null;
  let folder = path.posix.dirname(file);
  for (let hop = 0; hop < 12; hop++) {
    for (const name of ['README.md', 'README.rst', 'README.txt', 'README']) {
      const relative = folder === '.' ? name : folder + '/' + name;
      if (!snapshot.files.has(relative)) continue;
      const rows = read(relative)?.split(/\r\n|[\r\n\u2028\u2029]/);
      if (!rows) continue;
      for (const [i, line] of rows.entries()) {
        if (!contracts.test(line)) continue;
        const matches = line.match(/[A-Za-z_$][\w$]*/g) ?? [];
        if (matches.some((t) => names.has(t)))
          return { file: relative, anchor: i + 1, reason: 'Documented behavior of the selected code' };
      }
    }
    if (folder === '.') break;
    folder = path.posix.dirname(folder);
  }
  return null;
}

export function connectedSources(snapshot, seeds, { task, scope, blocked, wholeFiles }) {
  if (
    scope === 'direct' ||
    !keepBehavior.test(task) ||
    /\b(?:only|just)\s+(?:(?:use|include|read|inspect|consider|look at|work (?:in|on)|touch|change|edit|modify)\s+)?(?:the |these |this |those )?(?:selected |attached |chosen )?(?:files?|selection|lines?)\b|\b(?:selected|attached|these|this) files? only\b/i.test(
      task,
    )
  )
    return [];
  const result = [],
    readFiles = new Map();
  let budget = 768 * 1024;
  const read = (file) => {
    if (blocked.has(file)) return null;
    if (readFiles.has(file)) return readFiles.get(file);
    const meta = snapshot.files.get(file);
    if (!meta || meta.size > 192 * 1024 || meta.size > budget || readFiles.size >= 24) return null;
    budget -= meta.size;
    let value = null;
    try {
      value = maskedText(verifiedText(snapshot.root, file, meta.hash));
    } catch {
      /* Stale or unreadable evidence is omitted. */
    }
    readFiles.set(file, value);
    return value;
  };
  const used = new Set(seeds.map((s) => s.file));
  function offer(candidate) {
    if (candidate && !used.has(candidate.file) && result.length < 4) {
      used.add(candidate.file);
      result.push({ ...candidate, depth: 1, follow: false });
    }
  }
  for (const seed of seeds.slice(0, 12)) {
    if (blocked.has(seed.file)) continue;
    const html = /\.html?$/i.test(seed.file);
    if (!html && !wholeFiles.has(seed.file)) continue;
    const text = read(seed.file);
    if (!text) continue;
    if (wholeFiles.has(seed.file)) offer(nearestContract(seed.file, text, snapshot, read));
    if (!html || wholeFiles.has(seed.file)) continue;
    const page = localScripts(text, seed);
    if (!page) continue;
    for (const file of page.files) {
      const code = read(file);
      if (!code) continue;
      const [anchor] = listenerLines(file, code, page.id);
      if (anchor) offer({ file, anchor, reason: 'Event listener for the selected control' });
    }
  }
  return result;
}
