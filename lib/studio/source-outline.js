import { parse } from 'parse5';
const markup = /\.(?:html?|xhtml)$/i;
const limit = 160;
const clean = (s) => s.replace(/\s+/g, ' ').trim().slice(0, 100);
function htmlOutline(text) {
  const out = [],
    fallback = [],
    stack = [parse(text, { sourceCodeLocationInfo: true })];
  const label = (node) => {
    const parts = [],
      children = [node];
    let length = 0;
    while (children.length && length < 160) {
      const n = children.pop();
      if (n.nodeName === '#text') {
        parts.push(n.value);
        length += n.value.length;
      } else if (!['script', 'style', 'template'].includes(n.tagName))
        for (let i = (n.childNodes?.length ?? 0) - 1; i >= 0; i--) children.push(n.childNodes[i]);
    }
    return clean(parts.join(' '));
  };
  let seen = 0;
  while (stack.length && out.length < limit && seen++ < 40000) {
    const n = stack.pop(),
      tag = n.tagName,
      line = n.sourceCodeLocation?.startLine;
    if (['script', 'style', 'template'].includes(tag)) continue;
    if (line) {
      if (tag === 'title' || /^h[1-6]$/.test(tag)) {
        const name = label(n);
        if (name) out.push({ line, label: name, kind: tag === 'title' ? 'Page title' : 'Heading' });
      } else if (
        ['nav', 'section', 'form', 'main', 'footer', 'header'].includes(tag) &&
        fallback.length < limit
      ) {
        const name =
          n.attrs?.find((a) => a.name === 'aria-label')?.value ??
          n.attrs?.find((a) => a.name === 'id')?.value;
        if (name || tag === 'main')
          fallback.push({ line, label: clean(name || 'Main content'), kind: tag });
      }
    }
    for (let i = (n.childNodes?.length ?? 0) - 1; i >= 0; i--) stack.push(n.childNodes[i]);
  }
  return [...out, ...fallback.filter((a) => !out.some((b) => b.line === a.line))]
    .sort((a, b) => a.line - b.line)
    .slice(0, limit);
}
export function sourceOutline(file, lines, bytes) {
  if (bytes > 512 * 1024) return [];
  if (markup.test(file)) return htmlOutline(lines.join('\n'));
  const out = [];
  const pattern = /\.(?:css|scss|sass|less)$/i.test(file)
    ? /^\s*([^{};]+?)\s*\{\s*(?:\/\*.*)?$/
    : /\.sql$/i.test(file)
      ? /^\s*create\s+(?:(?:or replace|temporary|temp|unique)\s+)?(?:table|view|index|function|procedure|trigger)\s+(?:if not exists\s+)?([^\s(]+)/i
      : /\.mdx?$/i.test(file)
        ? /^#{1,6}\s+(.+?)\s*#*$/
        : /^\s*(?:(?:export|default|public|private|protected|static|abstract|async|pub|final|sealed|internal|open|unsafe|inline|declare|partial)\s+)*(?:(?:class|interface|enum|record|struct|def|function|fn|trait|module|namespace|type)\s+([\w$:.]+)|func\s+(?:\([^)]*\)\s*)?([\w$]+)|(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function|\([^)]*\)\s*=>))/;
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const hit = pattern.exec(lines[i].slice(0, 1200));
    if (hit) out.push({ line: i + 1, label: clean(hit[1] ?? hit[2] ?? hit[3]), kind: 'Section' });
  }
  return out;
}
export function findInSource(lines, needle, from = 1, direction = 1) {
  if (
    typeof needle !== 'string' ||
    !needle.length ||
    needle.length > 200 ||
    !Number.isSafeInteger(from) ||
    from < 1 ||
    ![1, -1].includes(direction)
  )
    throw Error('Choose a search term and a valid source line.');
  const literal = new RegExp(needle.replace(/[.*+?^$(){}\[\]|\\]/g, '\\$&'), 'iu');
  let total = 0,
    first,
    last,
    next;
  for (let i = 0; i < lines.length; i++) {
    const column = literal.exec(lines[i])?.index ?? -1;
    if (column < 0) continue;
    const hit = { line: i + 1, column: column + 1 };
    first ??= hit;
    last = hit;
    total++;
    if (direction === 1 && hit.line >= from) next ??= hit;
    if (direction === -1 && hit.line <= from) next = hit;
  }
  return { total, match: next ?? (direction === 1 ? first : last) ?? null };
}
