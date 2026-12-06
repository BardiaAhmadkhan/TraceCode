import { parse } from 'parse5';
import { verifiedText } from './files.js';
import { TextLines } from './line-edits.js';

const recent = new WeakMap();
const controls = new Set(['button', 'input', 'select', 'textarea', 'option', 'summary']);
const roles = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option']);
function ownerAt(text, offset) {
  const work = [{ node: parse(text, { sourceCodeLocationInfo: true }), owner: null }];
  while (work.length) {
    const { node, owner } = work.pop(),
      loc = node.sourceCodeLocation;
    if (loc && (offset < loc.startOffset || offset >= loc.endOffset)) continue;
    if (['head', 'style', 'script', 'template', 'noscript'].includes(node.tagName)) continue;
    if (node.nodeName === '#text' && loc) return /\{\{|<[%?]/.test(node.value) ? null : owner;
    const attrs = node.attrs ?? [];
    const isControl =
      controls.has(node.tagName) ||
      (node.tagName === 'a' && attrs.some((a) => a.name === 'href')) ||
      roles.has(attrs.find((a) => a.name === 'role')?.value?.toLowerCase());
    const nearest =
      isControl && loc?.startTag
        ? { line: loc.startTag.startLine, column: loc.startTag.startCol }
        : owner;
    if (nearest && loc?.startTag && offset < loc.startTag.endOffset) {
      for (const [name, range] of Object.entries(loc.attrs ?? {})) {
        if (!['aria-label', 'title', 'value', 'placeholder', 'alt'].includes(name)) continue;
        if (offset < range.startOffset || offset >= range.endOffset) continue;
        const eq = text.indexOf('=', range.startOffset);
        if (
          eq >= range.startOffset &&
          eq < offset &&
          !/\{\{|<[%?]/.test(text.slice(eq, range.endOffset))
        )
          return nearest;
      }
      return null;
    }
    for (const child of node.childNodes ?? []) work.push({ node: child, owner: nearest });
  }
  return null;
}

// A wording selection points inside a label. Browser recordings point at the
// opening tag. Only bridge those coordinates when the captured markup owns both.
export function wordingControl(snapshot, selection) {
  if (selection?.origin !== 'wording' || !/\.html?$/i.test(selection.file)) return null;
  const meta = snapshot.files.get(selection.file);
  if (!meta || selection.captureHash !== meta.hash || meta.size > 512 * 1024) return null;
  let cache = recent.get(snapshot);
  if (!cache) {
    cache = new Map();
    recent.set(snapshot, cache);
  }
  const key = JSON.stringify([selection.file, meta.hash, selection.line, selection.column]);
  if (cache.has(key)) return cache.get(key);
  let result = null;
  try {
    const text = verifiedText(snapshot.root, selection.file, meta.hash),
      doc = new TextLines(text);
    const i = selection.line - 1,
      col = selection.column;
    if (
      Number.isSafeInteger(i) &&
      i >= 0 &&
      i < doc.count &&
      Number.isSafeInteger(col) &&
      col > 0 &&
      col <= doc.end(i) - doc.starts[i]
    ) {
      result = ownerAt(text, doc.bom.length + doc.starts[i] + col - 1);
    }
  } catch {
    return null;
  }
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  return result;
}
