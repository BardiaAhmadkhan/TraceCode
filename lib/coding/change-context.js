import path from 'node:path';
import { firstPartySource, sourceImports } from './module-context.js';

const common = new Set(
  'assert equal expect test spec should setup tearDown require print main new len map get set add append split index count open build run make error catch TypeError String Number Object Array Promise true false this self return function method public private file code change project output current value using should with where when then from does need keep same also make must which'
    .toLowerCase()
    .split(/\s+/),
);
const words = (s) =>
  new Set(
    (
      s
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[a-z0-9]{3,}/g) ?? []
    )
      .map((w) => (w.length > 4 ? w.replace(/s$/, '') : w))
      .filter((w) => !common.has(w)),
  );
const identifiers = (s) =>
  [...s.matchAll(/\b([A-Za-z_$][\w$]{2,88})\b/g)]
    .filter(
      (m) =>
        !common.has(m[1].toLowerCase()) &&
        (/[_$]|[a-z][A-Z]/.test(m[1]) ||
          /^\s*\(/.test(s.slice(m.index + m[1].length, m.index + m[1].length + 8))),
    )
    .map((m) => m[1]);
const overlap = (a, b) => {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
};
const indent = (s) => s.match(/^\s*/)[0].replaceAll('\t', '        ').length;
function sourceWindow(doc, symbol, rows, query) {
  const line = symbol.line,
    base = indent(rows[line - 1] ?? ''),
    limit = Math.min(rows.length, line + 45);
  let end = limit;
  for (const s of doc.symbols)
    if (s.line > line && s.line <= limit && indent(rows[s.line - 1] ?? '') <= base) {
      end = s.line - 1;
      break;
    }
  let best = line,
    score = 0;
  for (let n = line + 1; n <= end; n++) {
    const text = rows[n - 1] ?? '';
    if (!text.trim() || text.length > 900 || /^\s*(?:\/\/|#|\*|""")/.test(text)) continue;
    const match = overlap(words(text), query),
      rank = match * 4 + Number(match > 0 && /\b(?:if|return|case|throw|raise)\b/.test(text));
    if (rank > score) {
      best = n;
      score = rank;
    }
  }
  return {
    file: doc.file,
    declaration: line,
    anchor: best,
    first: Math.max(line, best - 3),
    last: Math.min(end, best + 5),
  };
}
function goPackage(search, doc) {
  if (doc.goPackage === undefined) {
    const directive = search
      .rows(doc)
      ?.slice(0, 200)
      .find((line) => /^\s*package\s+[A-Za-z_]\w*\s*(?:\/\/.*)?$/.test(line));
    doc.goPackage = directive?.trim().split(/\s+/)[1] ?? null;
  }
  return doc.goPackage;
}
export function crossFileChanges(search, atlas, query, hits, blocked) {
  if (!search.declarations || !search.built || search.documents.length < 48) return [];
  const requested = words(query),
    explicit = new Set(identifiers(query).map((x) => x.toLowerCase()));
  const candidates = new Map();
  for (const hit of hits.slice(0, 4)) {
    const origin = atlas.docs.get(hit.file);
    if (!origin || blocked.has(origin.file)) continue;
    const lines = search.rows(origin);
    if (!lines) continue;
    let imports;
    for (let n = Math.max(1, hit.anchor - 6); n <= Math.min(lines.length, hit.anchor + 7); n++) {
      const text = lines[n - 1];
      if (text.length > 1100 || /^\s*(?:\/\/|#|\*|\/\*|"""|''')/.test(text)) continue;
      const code = text.replace(
        /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60|\/\/.*$|\s#.*$/g,
        ' ',
      );
      for (const id of new Set(identifiers(code).slice(0, 16))) {
        const key = id.toLowerCase(),
          targets = search.declarations.names.get(key);
        if (!targets || targets.size > 8) continue;
        const exact = explicit.has(key),
          lexical = overlap(words(id), requested),
          near = overlap(words(text), requested);
        if (!exact && !lexical && !near) continue;
        imports ??= new Set(
          (origin.imports ??= sourceImports(origin.file, lines)).flatMap((e) =>
            atlas.resolve(origin.file, e),
          ),
        );
        const eligible = [];
        for (const doc of targets) {
          if (doc === origin || blocked.has(doc.file) || !firstPartySource(doc.file)) continue;
          const imported = imports.has(doc.file);
          const samePackage =
            path.posix.dirname(origin.file) === path.posix.dirname(doc.file) &&
            /\.go$/.test(doc.file) &&
            /\.go$/.test(origin.file) &&
            !!goPackage(search, origin) &&
            goPackage(search, origin) === goPackage(search, doc);
          if (!imported && !samePackage && !(exact && targets.size === 1)) continue;
          const symbols = doc.symbols.filter((s) => s.name === id);
          if (symbols.length === 1) eligible.push({ doc, symbol: symbols[0], imported, samePackage });
        }
        if (eligible.length !== 1) continue;
        const item = eligible[0],
          score =
            Number(exact) * 14 +
            Number(item.imported) * 10 +
            Number(item.samePackage) * 3 +
            Math.min(4, lexical) * 4 +
            Math.min(3, near) +
            1 / (1 + Math.abs(n - hit.anchor));
        const index = item.doc.file + '#' + item.symbol.line,
          prev = candidates.get(index);
        if (!prev || score > prev.score)
          candidates.set(index, {
            ...item,
            score,
            evidenceFile: origin.file,
            evidenceLine: n,
            name: id,
          });
      }
    }
  }
  const output = [];
  for (const item of [...candidates.values()].sort(
    (a, b) =>
      b.score - a.score || a.doc.file.localeCompare(b.doc.file, 'en') || a.symbol.line - b.symbol.line,
  )) {
    if (output.some((x) => x.file === item.doc.file && Math.abs(x.declaration - item.symbol.line) < 12))
      continue;
    const rows = search.rows(item.doc);
    if (!rows) continue;
    output.push({
      ...sourceWindow(item.doc, item.symbol, rows, requested),
      name: item.name,
      evidenceFile: item.evidenceFile,
      evidenceLine: item.evidenceLine,
      link: item.imported
        ? 'local import'
        : item.samePackage
          ? 'same Go package and named declaration'
          : 'unique named declaration',
    });
    if (output.length === 2) break;
  }
  return output;
}
export function changeSeeds(sites) {
  return sites.flatMap((s) => {
    const base = { moduleHint: true, follow: false, depth: 2 };
    return [
      {
        ...base,
        file: s.file,
        first: s.first,
        last: s.last,
        anchor: s.anchor,
        reason: 'Referenced implementation ' + s.name,
      },
      ...(s.declaration < s.first
        ? [
            {
              ...base,
              file: s.file,
              first: s.declaration,
              last: s.declaration,
              anchor: s.declaration,
              reason: 'Referenced declaration ' + s.name,
            },
          ]
        : []),
      {
        ...base,
        file: s.evidenceFile,
        first: Math.max(1, s.evidenceLine - 1),
        last: s.evidenceLine + 1,
        anchor: s.evidenceLine,
        reason: 'Reference to ' + s.name,
      },
    ];
  });
}
