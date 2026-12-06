import { pythonDefinitionBounds } from './python-symbols.js';
const generic = new Set(
  'about action add apply array build call change check class clear close column compare count create current data default delete display edit ends export field file filter find finish first format from get give group handle help home identify import index input integer item join json key label last length library line list load map match method name number object open order output page parse path pretty public range read remove render report result return root row save search select set show sort source start state status stop string table target test text time trace type update user value write'.split(
    ' ',
  ),
);
const discourse = new Set(
  'across again along also another around behind both containing contains could current does each either every example first follow given here inside into later names near ordinary other project request results same should sizes some then there these those through under used using usual values when where which while with within words would'.split(
    ' ',
  ),
);
const indent = (line) => line.match(/^\s*/)[0].replaceAll('\t', '        ').length;
// Keep compact usage examples that show inputs and outputs together. Prose alone
// does not outrank the declaration. A genuine doctest keeps its result beside it.
function examples(lines, region, query, symbol) {
  if (
    !region ||
    !/\b(?:what|return\w*|outcomes?|outputs?|values?|labels?|examples?|give|report|render\w*|show|result\w*)\b/i.test(
      query,
    )
  )
    return [];
  const wanted = new Set(
    (query.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter(
      (w) => !generic.has(w) && !discourse.has(w),
    ),
  );
  const ranked = [];
  for (let i = region.first; i < Math.min(region.end, region.first + 44); i++) {
    const line = lines[i] ?? '';
    if (line.length > 280) continue;
    let last = i;
    const doctest = /^\s*(?:\/\/[/!]?|\*|#)?\s*>>>\s+\S/.test(line);
    if (doctest) {
      const next = lines[i + 1]?.trim();
      if (i + 1 >= region.end || !next || next.length > 200 || /^(?:>>>|\.{3}|"""|''')/.test(next))
        continue;
      last++;
    } else if (
      !/(\b(?:returns?|yields?|prints?|renders?|display(?:s|ed)?|outputs?)\b|=>|→|assert(?:_eq|Equal)?\b)/i.test(
        line,
      ) ||
      !/[\d"'=\x60]/.test(line)
    )
      continue;
    const words = new Set(line.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
    const matched = [...words].filter((w) => wanted.has(w)).length;
    ranked.push({
      first: i + 1,
      last: last + 1,
      score: matched + Number(words.has(symbol.toLowerCase())) + Number(doctest),
    });
  }
  return ranked
    .sort((a, b) => b.score - a.score || a.first - b.first)
    .slice(0, 3)
    .sort((a, b) => a.first - b.first)
    .map(({ first, last }) => ({ first, last }));
}
function leadingComment(lines, declaration) {
  let first = declaration;
  while (first > 0 && declaration - first < 32 && /^\s*(?:\/\/|\/\*|\*|#(?!\[))/.test(lines[first - 1]))
    first--;
  return first < declaration ? { first, end: declaration } : null;
}
// Keep independent owners within a file. A path match alone cannot distinguish
// two different operations in one service or a common utility module.
export function symbolEvidence(search, query, blocked = new Set()) {
  if (!search.built) return [];
  const names = new Map();
  for (const m of query.matchAll(/[A-Za-z_$][\w$]{2,100}/g)) {
    const raw = m[0],
      key = raw.toLowerCase(),
      before = query.slice(Math.max(0, m.index - 2), m.index),
      after = query.slice(m.index + raw.length, m.index + raw.length + 1);
    const nearby = query.slice(Math.max(0, m.index - 28), m.index);
    const marked =
      raw.includes('_') ||
      /[a-z][A-Z]/.test(raw) ||
      /[.\x60]$|::$/.test(before) ||
      after === '(' ||
      /\b(?:function|method|symbol|helper|class|filter|middleware|formatter|attribute)\s+(?:called\s+|named\s+)?$/i.test(
        nearby,
      );
    const singular = key.endsWith('s') ? key.slice(0, -1) : key;
    if (!marked && (key.length < 5 || generic.has(key) || generic.has(singular) || discourse.has(key)))
      continue;
    if (!names.has(key) || marked) names.set(key, { marked, raw });
  }
  if (!names.size) return [];
  const matches = new Map();
  for (const doc of search.declarations?.candidates([], names.keys()) ?? search.documents) {
    if (blocked.has(doc.file) || !doc.symbols) continue;
    for (const symbol of doc.symbols) {
      const key = symbol.name.toLowerCase();
      if (!names.has(key) || (!names.get(key).marked && symbol.name !== names.get(key).raw)) continue;
      if (!matches.has(key)) matches.set(key, []);
      const row = matches.get(key);
      if (row.length < 4) row.push({ doc, symbol });
    }
  }
  const supported = new Map();
  for (const list of matches.values())
    if (list.length === 1) supported.set(list[0].doc.file, (supported.get(list[0].doc.file) ?? 0) + 1);
  const out = [],
    python = new Map();
  for (const [key, rows] of [...matches].sort(
    (a, b) =>
      Number(names.get(b[0]).marked) - Number(names.get(a[0]).marked) || b[0].length - a[0].length,
  )) {
    if (rows.length !== 1 || (!names.get(key).marked && supported.get(rows[0].doc.file) < 2)) continue;
    const { doc, symbol } = rows[0],
      lines = search.rows(doc);
    if (!lines) continue;
    const first = symbol.line - 1,
      head = lines[first] ?? '',
      base = indent(head);
    let end = Math.min(lines.length, first + 160);
    for (const other of doc.symbols) {
      if (other.line <= symbol.line || other.line - 1 >= end) continue;
      if (indent(lines[other.line - 1]) <= base) {
        end = other.line - 1;
        break;
      }
    }
    let start = first + 1,
      headerEnd = first + 1,
      documentation = leadingComment(lines, first),
      returns;
    if (/\.pyi?$/.test(doc.file) && doc.meta.size <= 512 * 1024) {
      if (!python.has(doc.file)) python.set(doc.file, pythonDefinitionBounds(lines));
      const bounds = python.get(doc.file)(symbol.name, symbol.line);
      if (!bounds) continue;
      documentation = bounds.documentation;
      returns = bounds.returns;
      headerEnd = bounds.headerEnd;
      start = bounds.bodyStart;
      end = Math.min(bounds.end, lines.length);
    }
    while (end > first + 1 && !lines[end - 1].trim()) end--;
    const segments = [];
    function push(from, to) {
      if (from >= to) return;
      const previous = segments.at(-1);
      if (previous && previous.last >= from) previous.last = Math.max(previous.last, to);
      else segments.push({ first: from + 1, last: to });
    }
    push(first, Math.min(headerEnd, first + 8));
    push(start, Math.min(end, start + 15));
    if (end > start + 15) {
      let exit = -1;
      for (let i = end - 1; i > start; i--) {
        if (/^\s*(?:return\b|raise\b|throw\b|yield\b)/.test(lines[i])) {
          exit = i;
          break;
        }
      }
      if (exit > start + 12) push(Math.max(start + 15, exit - 5), Math.min(end, exit + 2));
    }
    if (!returns) {
      returns = [];
      for (const range of segments)
        for (let n = range.first; n <= range.last; n++)
          if (/^\s*return\s+\S/.test(lines[n - 1])) returns.push({ first: n, last: n });
    }
    out.push({
      file: doc.file,
      name: symbol.name,
      line: symbol.line,
      segments,
      examples: examples(lines, documentation, query, symbol.name),
      returns,
    });
    if (out.length >= 4) break;
  }
  return out;
}
export function symbolSeeds(owners) {
  return owners.flatMap((o) =>
    o.segments.map((r) => ({
      file: o.file,
      anchor: r.first,
      first: r.first,
      last: r.last,
      reason: 'Named declaration ' + o.name,
      moduleHint: true,
      strongSymbol: true,
      follow: false,
      depth: 0,
    })),
  );
}
// Examples have a separate small allowance, so adding one cannot remove an implementation line.
export function documentedExamples(owners, docs, ledger, privacy, shown) {
  const result = [];
  let exampleBytes = 0,
    returnBytes = 0;
  const seen = new Set();
  for (const owner of owners) {
    const d = docs.get(owner.file);
    if (
      !d ||
      d.marked ||
      !ledger.some((r) => r.file === owner.file && r.hash === d.hash) ||
      (privacy && privacy.conceal(owner.file) !== owner.file)
    )
      continue;
    const exits = (owner.returns ?? []).filter(
      (r) =>
        !(shown ?? []).some(
          (x) => x.file === owner.file && x.hash === d.hash && x.first <= r.first && x.last >= r.last,
        ),
    );
    const rank = (r) => {
      const line = d.lines[r.first - 1] ?? '';
      return (
        (/\bif\b.*\belse\b|\?.*:/.test(line) ? 3 : 0) +
        (/\breturn\s+[\w$]+(?:[.(\[\s+*/-])/.test(line) ? 1 : 0)
      );
    };
    const excerpts = [
      ...(owner.examples ?? []).map((r) => ({ ...r, kind: 'example' })),
      ...exits
        .sort((a, b) => rank(b) - rank(a) || a.first - b.first)
        .slice(0, 3)
        .map((r) => ({ ...r, kind: 'return' })),
    ];
    for (const r of excerpts) {
      if (r.first < 1 || r.last < r.first || r.last - r.first > 2 || r.last > d.lines.length) continue;
      const lines = [];
      for (let n = r.first; n <= r.last; n++)
        if (typeof d.lines[n - 1] === 'string') lines.push(d.lines[n - 1].trim());
      if (lines.length !== r.last - r.first + 1) continue;
      const text = lines.join('\n'),
        cost = Buffer.byteLength(owner.file + text) + 24;
      const key = owner.file + '@' + r.first;
      if (seen.has(key) || result.length >= 12) continue;
      if (r.kind === 'return') {
        if (returnBytes + cost > 680) continue;
        returnBytes += cost;
      } else {
        if (exampleBytes + cost > 800) continue;
        exampleBytes += cost;
      }
      result.push({ file: owner.file, hash: d.hash, line: r.first, text, kind: r.kind });
      seen.add(key);
    }
  }
  return result;
}

// Only copy lines already exposed by the verified packet. If a decisive window
// was clipped or a coordinate is unavailable, preserve the complete handoff.
export function focusedAnswerEvidence(docs, ledger, shown, seeds, full) {
  const focus = seeds.filter((s) => s.strongSymbol);
  if (!focus.length) return null;
  const groups = new Map(),
    names = new Set();
  for (const s of focus) {
    const doc = docs.get(s.file);
    if (!doc || s.last - s.first > 40) return null;
    let lines = groups.get(s.file);
    if (!lines) groups.set(s.file, (lines = new Set()));
    for (let n = s.first; n <= s.last; n++) {
      if (!shown.some((r) => r.file === s.file && r.hash === doc.hash && r.first <= n && r.last >= n))
        return null;
      lines.add(n);
    }
    names.add(s.reason.slice('Named declaration '.length));
  }
  const chunks = [];
  for (const [file, numbers] of groups) {
    chunks.push(file);
    for (const n of [...numbers].sort((a, b) => a - b))
      chunks.push(n + ' | ' + docs.get(file).lines[n - 1]);
  }
  let examples = 0;
  const expanded = new Set(groups.keys());
  for (const r of shown) {
    if (groups.has(r.file) || examples >= 3) continue;
    const doc = docs.get(r.file);
    if (!doc || doc.hash !== r.hash) continue;
    for (let n = r.first; n <= r.last && examples < 3; n++) {
      const line = doc.lines[n - 1];
      if (
        line.length > 360 ||
        !/\b(?:assert\w*|expect|should)\b/i.test(line) ||
        ![...names].some((name) => line.includes(name))
      )
        continue;
      chunks.push(r.file + ':' + n + ' | ' + line);
      expanded.add(r.file);
      examples++;
    }
  }
  const leads = new Map();
  for (const r of ledger)
    if (!expanded.has(r.file) && !leads.has(r.file)) leads.set(r.file, r.anchors?.[0] ?? r.first);
  if (leads.size)
    chunks.push(
      'Related source locations: ' +
        [...leads]
          .slice(0, 6)
          .map(([f, n]) => f + ':' + n)
          .join(', '),
    );
  const text = chunks.join('\n');
  return Buffer.byteLength(text) < Buffer.byteLength(full) ? text : null;
}
