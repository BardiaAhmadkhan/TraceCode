import { parse } from 'parse5';

const controls = new Set(['button', 'a', 'input', 'textarea', 'select', 'option', 'summary']);
const roles = new Set(['button', 'link', 'tab', 'checkbox', 'switch', 'radio', 'option', 'menuitem']);
const technical =
  /^(?:id|class|style|name|type|for|href|src|role|aria-controls|aria-labelledby|aria-describedby|data-(?:testid|test|handler|action|tracecode(?:-.+)?))$/;

// Index verified authored positions. The same spelling can be a DOM id, an
// accessible name and a visible caption on the very same line.
function labelIndex(rows) {
  const starts = new Uint32Array(rows.length);
  for (let i = 1; i < rows.length; i++) starts[i] = starts[i - 1] + rows[i - 1].length + 1;
  const ranges = [],
    todo = [{ node: parse(rows.join('\n'), { sourceCodeLocationInfo: true }), hidden: false }];
  let visited = 0;
  while (todo.length) {
    if (++visited > 60000 || ranges.length > 16000) return null;
    const { node, hidden, parentControl } = todo.pop(),
      loc = node.sourceCodeLocation,
      attrs = node.attrs ?? [];
    const concealed =
      hidden ||
      ['style', 'template', 'head'].includes(node.tagName) ||
      attrs.some(
        (a) =>
          a.name === 'hidden' ||
          (node.tagName === 'input' && a.name === 'type' && a.value.toLowerCase() === 'hidden'),
      );
    const interactive =
      controls.has(node.tagName) || roles.has(attrs.find((a) => a.name === 'role')?.value);
    const owner = interactive && loc?.startTag ? loc.startTag.startOffset : parentControl;
    if (node.nodeName === '#text' && loc && (concealed || owner !== undefined))
      ranges.push({ from: loc.startOffset, to: loc.endOffset, hidden: concealed, owner, text: true });
    for (const a of attrs) {
      const where = loc?.attrs?.[a.name];
      if (!where) continue;
      const caption =
        ['aria-label', 'aria-description', 'alt', 'title', 'placeholder'].includes(a.name) ||
        (a.name === 'label' && ['option', 'optgroup', 'track'].includes(node.tagName)) ||
        (a.name === 'value' &&
          node.tagName === 'input' &&
          attrs.some((v) => v.name === 'type' && /^(?:button|submit|reset)$/i.test(v.value)));
      if (concealed || technical.test(a.name) || caption)
        ranges.push({
          from: where.startOffset,
          to: where.endOffset,
          hidden: concealed || !caption,
          owner: caption ? owner : undefined,
        });
    }
    if (node.content) todo.push({ node: node.content, hidden: true });
    for (const child of node.childNodes ?? [])
      todo.push({ node: child, hidden: concealed, parentControl: owner });
  }
  ranges.sort((a, b) => a.from - b.from);
  return (row, column) => {
    const offset = starts[row] + column - 1;
    let lo = 0,
      hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid].from <= offset) lo = mid + 1;
      else hi = mid;
    }
    const range = ranges[lo - 1];
    return range && offset < range.to ? range : undefined;
  };
}
export function visibleWordings(search, hits) {
  const seen = new Map(),
    result = [];
  let bytes = 0;
  for (const hit of hits) {
    const { doc } = hit;
    if (!/\.html?$/i.test(doc.file)) {
      result.push(hit);
      continue;
    }
    if (!seen.has(doc)) {
      let index = null;
      if (doc.meta.size <= 512 * 1024 && bytes + doc.meta.size <= 2 * 1024 * 1024 && seen.size < 24) {
        bytes += doc.meta.size;
        const rows = search.rows(doc);
        if (rows) index = labelIndex(rows);
      }
      seen.set(doc, index);
    }
    const match = seen.get(doc)?.(hit.anchor - 1, hit.column);
    if (!match?.hidden) result.push({ ...hit, owner: match?.owner, visibleText: !!match?.text });
  }
  return result;
}
export function wordingTargets(hits) {
  const targets = new Map();
  for (const hit of hits) {
    const key = JSON.stringify([
      hit.file,
      hit.owner ?? null,
      ...(hit.owner === undefined ? [hit.anchor, hit.column] : []),
    ]);
    const prior = targets.get(key);
    if (!prior || (!prior.visibleText && hit.visibleText)) targets.set(key, hit);
  }
  return [...targets.values()];
}
