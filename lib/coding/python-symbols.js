import path from 'node:path';
import { parser } from '@lezer/python';
import { verifiedText } from './files.js';

const definition = (n) => n?.name === 'FunctionDefinition' || n?.name === 'ClassDefinition';
function visit(node, fn) {
  const cursor = node.cursor();
  let depth = 0;
  for (;;) {
    if (fn(cursor.node) !== false && cursor.firstChild()) {
      depth++;
      continue;
    }
    while (depth > 0 && !cursor.nextSibling()) {
      cursor.parent();
      depth--;
    }
    if (!depth) return;
  }
}
function lineAt(starts, pos) {
  let lo = 0,
    hi = starts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid;
  }
  return lo + 1;
}
function relativeModule(from, name, files) {
  const dots = /^\.+/.exec(name)[0].length;
  let dir = path.posix.dirname(from);
  for (let n = 1; n < dots; n++) {
    if (dir === '.') return;
    dir = path.posix.dirname(dir);
  }
  const base = path.posix.join(dir, name.slice(dots).replaceAll('.', '/'));
  const matches = [base + '.py', base + '/__init__.py'].filter((f) => files.has(f));
  return matches.length === 1 ? matches[0] : undefined;
}

// Query a verified document by its declaration name and line. The parser supplies
// the true signature and body boundaries, including multiline headers and docstrings.
export function pythonDefinitionBounds(lines) {
  const text = lines.join('\n'),
    starts = [0];
  for (let i = 0; i < lines.length - 1; i++) starts.push(starts[i] + lines[i].length + 1);
  const tree = parser.parse(text);
  return (name, line) => {
    const row = lines[line - 1],
      at = row?.indexOf(name);
    if (at === undefined || at < 0) return null;
    let node = tree.resolveInner(starts[line - 1] + at + 1, -1);
    while (node && !definition(node)) node = node.parent;
    if (!node) return null;
    const id = node.getChild('VariableName'),
      body = node.getChild('Body');
    if (!id || !body || text.slice(id.from, id.to) !== name || lineAt(starts, id.from) !== line)
      return null;
    let first = body.firstChild;
    if (first?.name === ':') first = first.nextSibling;
    while (first?.name === 'Comment') first = first.nextSibling;
    let documentation;
    if (
      first?.name === 'ExpressionStatement' &&
      ['String', 'ContinuedString'].includes(first.firstChild?.name)
    ) {
      documentation = { first: lineAt(starts, first.from) - 1, end: lineAt(starts, first.to - 1) };
      first = first.nextSibling;
    }
    const returns = [];
    let visited = 0;
    visit(node, (n) => {
      if (
        ++visited > 12000 ||
        (n.from !== node.from && (definition(n) || n.name === 'LambdaExpression'))
      )
        return false;
      if (n.name === 'ReturnStatement' && returns.length < 48) {
        const first = lineAt(starts, n.from),
          last = lineAt(starts, Math.max(n.from, n.to - 1));
        if (last - first <= 2) returns.push({ first, last });
      }
    });
    return {
      documentation,
      returns,
      headerEnd: lineAt(starts, body.from),
      bodyStart: first ? lineAt(starts, first.from) - 1 : lineAt(starts, body.to - 1),
      end: lineAt(starts, Math.max(node.from, node.to - 1)),
    };
  };
}

// Accept direct calls to a unique module-level definition or explicit relative
// import. An assignment, parameter, wildcard import or unknown use makes the
// binding ambiguous. Measured execution remains available for dynamic dispatch.
export function pythonDeclarations(snapshot, seeds, note, related) {
  const cache = new Map(),
    result = [],
    seen = new Set();
  let bytes = 0;
  function document(file) {
    if (cache.has(file)) return cache.get(file);
    const meta = snapshot.files.get(file);
    if (!meta) return;
    if (cache.size >= 32 || meta.size > 512 * 1024 || bytes + meta.size > 4 * 1024 * 1024) {
      note('Python declaration analysis reached its file or size limit.');
      return;
    }
    cache.set(file, null);
    try {
      const text = verifiedText(snapshot.origin, file, meta.hash),
        starts = [0];
      for (const m of text.matchAll(/\r\n|[\r\n]/g)) starts.push(m.index + m[0].length);
      const tree = parser.parse(text),
        bindings = new Map(),
        unsafe = new Set();
      const value = (n) => text.slice(n.from, n.to);
      let wildcard = false;
      for (let n = tree.topNode.firstChild; n; n = n.nextSibling) {
        const child = n.name === 'DecoratedStatement' ? n.getChild('FunctionDefinition') : n;
        if (child?.name === 'FunctionDefinition') {
          const symbol = child.getChild('VariableName'),
            key = value(symbol);
          if (bindings.has(key)) unsafe.add(key);
          bindings.set(key, { file, node: n, decl: symbol });
        } else if (n.name === 'ImportStatement') {
          const match = /^from\s+(\.+[\w.]*)\s+import\s+(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(value(n));
          if (match) {
            const key = match[3] || match[2];
            if (bindings.has(key)) unsafe.add(key);
            bindings.set(key, {
              file: relativeModule(file, match[1], snapshot.files),
              name: match[2],
              origin: n,
            });
          }
        }
      }
      visit(tree.topNode, (n) => {
        if (n.name === 'ImportStatement' && /\bimport\s+\*/.test(value(n))) wildcard = true;
        if (n.name !== 'VariableName') return;
        const key = value(n),
          binding = bindings.get(key);
        if (!binding) return;
        const p = n.parent;
        if (p?.name === 'CallExpression' && p.firstChild.from === n.from) return;
        if (
          n.from !== binding.decl?.from &&
          !(binding.origin && n.from >= binding.origin.from && n.to <= binding.origin.to)
        )
          unsafe.add(key);
      });
      const doc = { tree, text, starts, file, bindings, unsafe, wildcard };
      bytes += meta.size;
      cache.set(file, doc);
      return doc;
    } catch {
      note('Withheld changed or unreadable Python source: ' + file);
    }
  }
  function add(doc, n, anchor, reason, depth) {
    const first = lineAt(doc.starts, n.from),
      last = lineAt(doc.starts, Math.max(n.from, n.to - 1));
    const key = [doc.file, first, last, anchor, reason, depth].join('|');
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ file: doc.file, first, last, anchor: anchor || first, reason, depth });
    }
  }
  for (const seed of seeds) {
    if (!/\.py$/i.test(seed.file)) continue;
    const doc = document(seed.file),
      start = doc?.starts[seed.anchor - 1];
    if (start === undefined) continue;
    const end = doc.starts[seed.anchor] ?? doc.text.length;
    const offset = seed.column
      ? Math.max(0, seed.column - 1)
      : Math.max(0, doc.text.slice(start, end).search(/\S/));
    const pos = Math.min(Math.max(start, end - 1), start + offset + 1);
    let statement, scope;
    for (let n = doc.tree.resolveInner(pos, -1); n; n = n.parent) {
      if (!statement && n.name.endsWith('Statement')) statement = n;
      if (definition(n)) {
        scope = n;
        break;
      }
    }
    const bindingSite = seed.reason === 'Live control declaration' || seed.layer === 'database';
    let node = bindingSite ? statement || scope : scope || statement;
    if (!node) continue;
    if (node.parent?.name === 'DecoratedStatement') node = node.parent;
    add(doc, node, seed.anchor, seed.reason, seed.depth ?? 0);
    if (!related || seed.follow === false || doc.wildcard || (seed.depth ?? 0) > 0) continue;
    // Do not attribute calls in a separate, nested function to its enclosing declaration.
    let visited = 0;
    visit(node, (n) => {
      if (++visited > 12000 || result.length >= 256) return false;
      if (definition(n) && n.from !== scope?.from && n.from !== node.from) return false;
      if (n.name !== 'CallExpression' || n.firstChild?.name !== 'VariableName') return;
      const symbol = doc.text.slice(n.firstChild.from, n.firstChild.to);
      const binding = doc.bindings.get(symbol);
      if (!binding?.file || doc.unsafe.has(symbol)) return;
      if (binding.node) {
        if (binding.node.from !== node.from)
          add(doc, binding.node, 0, 'Direct Python call (static)', 1);
        return;
      }
      const target = document(binding.file),
        dest = target?.bindings.get(binding.name);
      if (!dest?.node || target.unsafe.has(binding.name) || target.wildcard) return;
      add(doc, binding.origin, 0, 'Python import binding', 1);
      add(target, dest.node, 0, 'Direct Python call (static)', 1);
    });
  }
  return result;
}
