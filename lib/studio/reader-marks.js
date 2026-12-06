import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const keywords = new Set(
  'add all alter and as asc begin by case check column commit constraint create cross database default delete desc distinct drop else end exists false foreign from full group having if in index inner insert integer into is join key left limit not null numeric on or order outer pragma primary real references right rollback select set table text then true union unique update values varchar view when where with'.split(
    ' ',
  ),
);
function* sqlTokens(text) {
  const sql =
    /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(\$(?:[a-z_][a-z_0-9]*)?\$)[\s\S]*?(?:\1|$)|'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|\[(?:[^\]]|\]\])*(?:\]|$)|\x60(?:\x60\x60|[^\x60])*(?:\x60|$)|[a-z_][\w$]*|\b\d+(?:\.\d+)?\b/gi;
  for (const m of text.matchAll(sql)) {
    const s = m[0];
    const type =
      s.startsWith('--') || s.startsWith('/*')
        ? 'comment'
        : s[0] === "'" || m[1] || /^\d/.test(s)
          ? 'literal'
          : keywords.has(s.toLowerCase())
            ? 'keyword'
            : null;
    if (type) yield [m.index, m.index + s.length, type];
  }
}
function* scriptTokens(text) {
  const ts = require('typescript'),
    kind = ts.SyntaxKind,
    scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  for (let token = scanner.scan(); token !== kind.EndOfFileToken; token = scanner.scan()) {
    const type =
      token >= kind.FirstKeyword && token <= kind.LastKeyword
        ? 'keyword'
        : [
              kind.NumericLiteral,
              kind.BigIntLiteral,
              kind.StringLiteral,
              kind.NoSubstitutionTemplateLiteral,
            ].includes(token)
          ? 'literal'
          : token === kind.SingleLineCommentTrivia || token === kind.MultiLineCommentTrivia
            ? 'comment'
            : null;
    if (type) yield [scanner.getTokenPos(), scanner.getTextPos(), type];
  }
}
const codeWords = new Set(
  'as async await break case catch class const continue def do else enum except export extends false finally fn for from func function go if implements import in interface let match namespace new nil none null package pass private protected pub public raise return static struct switch this throw true try type use using var void while yield'.split(
    ' ',
  ),
);
function* generalTokens(text, file) {
  const css = /\.(?:css|less|scss|sass)$/i.test(file),
    hash = /\.(?:py|rb|ya?ml|toml|sh|r|ps1)$/i.test(file);
  const lexer =
    /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|#[\w-]+|#[^\n]*|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|\b\d+(?:\.\d+)?(?:px|rem|em|%)?|[-\w$]+/g;
  for (let m; (m = lexer.exec(text));) {
    const t = m[0];
    let type;
    if (t[0] === '#' && hash) {
      const end = text.indexOf('\n', m.index);
      lexer.lastIndex = end < 0 ? text.length : end;
      yield [m.index, lexer.lastIndex, 'comment'];
      continue;
    }
    if (t.startsWith('/*') || t.startsWith('//')) type = 'comment';
    else if (/^["'\d]/.test(t) || (css && t[0] === '#')) type = 'literal';
    else if (codeWords.has(t.toLowerCase())) type = 'keyword';
    else if (css && /^\s*:/.test(text.slice(lexer.lastIndex, lexer.lastIndex + 12))) type = 'attribute';
    if (type) yield [m.index, lexer.lastIndex, type];
  }
}
function* markupTokens(text) {
  const tags =
    /<!--[\s\S]*?(?:-->|$)|<![^>]*(?:>|$)|<\/?[\w:.-]+(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/g;
  for (let m; (m = tags.exec(text));) {
    const tag = m[0],
      at = m.index;
    if (tag.startsWith('<!--')) {
      yield [at, at + tag.length, 'comment'];
      continue;
    }
    if (tag.startsWith('<!')) {
      yield [at, at + tag.length, 'keyword'];
      continue;
    }
    const name = /^<\/?[\w:.-]+/.exec(tag)[0];
    yield [at, at + name.length, 'tag'];
    const attr = /[\w:.-]+|"(?:[^"]*(?:"|$))|'(?:[^']*(?:'|$))'/g;
    attr.lastIndex = name.length;
    for (let a; (a = attr.exec(tag));)
      yield [at + a.index, at + attr.lastIndex, /^["']/.test(a[0]) ? 'literal' : 'attribute'];
    if (tag.endsWith('>')) yield [at + tag.length - 1, at + tag.length, 'tag'];
    const raw = /^<(script|style|title|textarea)\b/i.exec(tag);
    if (raw && !tag.endsWith('/>')) {
      const start = tags.lastIndex,
        endTag = new RegExp('</' + raw[1] + '\\s*>', 'ig');
      endTag.lastIndex = start;
      const end = endTag.exec(text)?.index ?? text.length,
        body = text.slice(start, end),
        name = raw[1].toLowerCase();
      if (name === 'script' || name === 'style')
        for (const [a, b, kind] of name === 'script'
          ? scriptTokens(body)
          : generalTokens(body, 'embedded.css'))
          yield [start + a, start + b, kind];
      tags.lastIndex = end;
    }
  }
}
// Positions refer to the literal display string. The renderer adds text nodes and never interprets file markup.
export function readerMarks(file, lines, first, count) {
  const sql = /\.sql$/i.test(file);
  const markup = /\.(?:html?|xml|svg|xhtml|vue|svelte|astro)$/i.test(file),
    script = /\.[cm]?[jt]sx?$/i.test(file);
  if (
    !sql &&
    !markup &&
    !script &&
    !/\.(?:css|scss|sass|less|py|rb|java|kt|kts|cs|go|rs|c|h|cc|cpp|hpp|php|swift|dart|json|yml|yaml|toml|sh|ps1|r)$/i.test(
      file,
    )
  )
    return;
  const stop = Math.min(lines.length, first - 1 + count),
    starts = [],
    marks = [];
  let offset = 0;
  let begin = first - 1,
    context = 0;
  while (begin > 0 && context + lines[begin - 1].length + 1 < 48000) {
    context += lines[--begin].length + 1;
  }
  for (let i = begin; i < stop; i++) {
    if (i >= first - 1) {
      starts.push(offset);
      marks.push([]);
    }
    offset += lines[i].length + 1;
    if (offset > 96 * 1024) return;
  }
  let row = 0;
  const text = lines.slice(begin, stop).join('\n');
  for (const [start, end, type] of (sql
    ? sqlTokens
    : markup
      ? markupTokens
      : script
        ? scriptTokens
        : generalTokens)(text, file)) {
    if (end <= starts[0]) continue;
    while (row + 1 < starts.length && start >= starts[row + 1]) row++;
    for (let i = row; i < starts.length && starts[i] < end; i++) {
      const length = lines[first - 1 + i].length;
      const a = Math.max(0, start - starts[i]),
        b = Math.min(end - starts[i], length > 900 ? 899 : length);
      if (a < b) marks[i].push([a, b, type]);
    }
  }
  return marks;
}
