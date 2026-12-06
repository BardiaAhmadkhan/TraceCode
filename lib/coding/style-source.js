import postcss from 'postcss';
import { parse } from 'parse5';
import { verifiedText } from './files.js';

function fragments(file, source) {
  if (/\.css$/i.test(file)) return [{ text: source, offset: 0 }];
  if (!/\.html?$/i.test(file)) return [];
  const parts = [],
    nodes = [parse(source, { sourceCodeLocationInfo: true })];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.childNodes) nodes.push(...node.childNodes);
    if (node.tagName !== 'style') continue;
    const loc = node.sourceCodeLocation;
    if (loc?.startTag && loc.endTag)
      parts.push({
        text: source.slice(loc.startTag.endOffset, loc.endTag.startOffset),
        offset: loc.startTag.endLine - 1,
      });
  }
  return parts;
}
export function styleSources(snapshot, rules) {
  const grouped = new Map(),
    result = [];
  for (const { file, selector } of rules ?? []) {
    if (!grouped.has(file)) grouped.set(file, new Set());
    grouped.get(file).add(selector);
  }
  for (const [file, selectors] of grouped) {
    try {
      const source = verifiedText(snapshot.origin, file, snapshot.files.get(file).hash),
        found = new Map();
      for (const { text, offset } of fragments(file, source))
        postcss.parse(text, { from: undefined }).walkRules((rule) => {
          const selector = rule.selector.trim();
          if (!selectors.has(selector)) return;
          if (found.has(selector)) {
            found.set(selector, null);
            return;
          }
          const first = offset + rule.source.start.line,
            last = offset + rule.source.end.line;
          found.set(selector, {
            file,
            anchor: first,
            first,
            last,
            reason: 'Matched style rule · ' + selector,
            selector,
          });
        });
      result.push(...[...found.values()].filter(Boolean));
    } catch {
      /* Unreadable, ambiguous and unparsed styles do not establish source locations. */
    }
  }
  return result;
}
