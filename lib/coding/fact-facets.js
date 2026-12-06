import { firstPartySource, testPath } from './module-context.js';
const general = new Set(
  'show shows tell give report return returns using use with from which what when then that these those should would could whether there their this into they number result results item items ordinary value values exact through follow follows asks give track project source files library following only one two three name names start please about appear output outputs generates determine answer work works array string strings before after more details other same field fields each list lists'.split(
    ' ',
  ),
);
const tokens = (text) =>
  new Set(
    (
      text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[a-z][a-z0-9]{2,}/g) ?? []
    )
      .filter((w) => !general.has(w))
      .map((w) => (w.length > 5 && !/(?:ss|us|is)$/.test(w) ? w.replace(/s$/, '') : w))
      .filter((w) => !general.has(w)),
  );
const lexical = (word) => (word.length > 4 ? 2 : 1);
export function factClauses(text) {
  const parts = [];
  let start = 0,
    close = '',
    depth = 0;
  function cut(next) {
    const s = text
      .slice(start, next)
      .trim()
      .replace(/^(?:and|or|then|also)\s+/i, '');
    if (s.length >= 8 && s.length <= 350 && tokens(s).size) parts.push(s);
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (close) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === close) close = '';
      continue;
    }
    if (ch === '"' || ch === '“' || ch === '‘' || ch.charCodeAt(0) === 96) {
      close = ch === '“' ? '”' : ch === '‘' ? '’' : ch;
      continue;
    }
    if (ch === "'" && !/\w/.test(text[i - 1] ?? '')) {
      close = "'";
      continue;
    }
    if ('([{'.includes(ch)) {
      depth++;
      continue;
    }
    if (')]}'.includes(ch)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth) continue;
    const join = ch === ' ' && /^(?:\s+(?:and|as well as|whereas)\s+)/i.exec(text.slice(i, i + 18));
    if (
      join ||
      ch === ';' ||
      ch === '?' ||
      ch === ',' ||
      (ch === '.' && /\s/.test(text[i + 1] ?? ''))
    ) {
      cut(i);
      i += join ? join[0].length - 1 : 0;
      start = i + 1;
    }
  }
  cut(text.length);
  const selected = [],
    seen = new Set();
  for (const p of parts) {
    const t = tokens(p),
      newTerms = [...t].filter((k) => !seen.has(k));
    if (!newTerms.length) continue;
    selected.push({ text: p, terms: t, unique: new Set(newTerms) });
    for (const k of t) seen.add(k);
    if (selected.length === 4) break;
  }
  return selected.length >= 2 ? selected : [];
}
// Each independent clause gets a vote for its strongest local passage. Repeated
// high-frequency words cannot crowd out a second, independently supported clause.
export function factualPassages(search, atlas, query, blocked) {
  if (!search.built || !search.declarations) return [];
  const clauses = factClauses(query);
  if (!clauses.length) return [];
  const pool = new Map(),
    notes = search.notes,
    choice = search.wordingChoice;
  try {
    for (const [i, q] of clauses.entries()) {
      const ranked = [
        ...search.find(q.text, 'general', blocked, new Set(), false, blocked, true).slice(0, 3),
        ...atlas.concepts(q.text, blocked).slice(0, 2),
      ];
      for (const h of ranked) {
        if (blocked.has(h.file) || (!firstPartySource(h.file) && !testPath(h.file))) continue;
        const doc = atlas.docs.get(h.file),
          rows = doc && search.rows(doc);
        if (!rows) continue;
        let best;
        for (
          let line = Math.max(1, h.anchor - 8);
          line <= Math.min(rows.length, h.anchor + 10);
          line++
        ) {
          const raw = rows[line - 1];
          if (
            !raw.trim() ||
            raw.length > 350 ||
            /^\s*(?:\/\/|#|\*|\/\*|import\b|from\s+\S+\s+import)/.test(raw)
          )
            continue;
          const words = tokens(raw),
            match = [...q.terms].filter((t) => words.has(t));
          if (
            !match.some((t) => q.unique.has(t)) ||
            !(match.length >= 2 || match.some((t) => t.length >= 7))
          )
            continue;
          const value =
            match.reduce((s, t) => s + lexical(t) + (q.unique.has(t) ? 1 : 0), 0) +
            Number(/\b(?:return|case|assert\w*|if|throw|raise|def|class|function)\b/.test(raw)) +
            1 / (2 + Math.abs(h.anchor - line));
          if (!best || value > best.score)
            best = { file: h.file, anchor: line, score: value, matched: match };
        }
        if (!best) continue;
        const key = best.file + '#' + best.anchor;
        const entry = pool.get(key) ?? { ...best, votes: new Map() };
        entry.votes.set(i, Math.max(entry.votes.get(i) ?? 0, best.score));
        pool.set(key, entry);
      }
    }
  } finally {
    search.notes = notes;
    search.wordingChoice = choice;
  }
  const remaining = new Set(clauses.map((_, i) => i)),
    chosen = [];
  while (remaining.size && chosen.length < 3) {
    let best,
      weight = 0;
    for (const p of pool.values()) {
      if (chosen.some((s) => s.file === p.file && Math.abs(s.anchor - p.anchor) < 6)) continue;
      const score = [...p.votes].reduce((sum, [q, value]) => sum + (remaining.has(q) ? value : 0), 0);
      if (score > weight) {
        best = p;
        weight = score;
      }
    }
    if (!best) break;
    for (const q of best.votes.keys()) remaining.delete(q);
    chosen.push({
      file: best.file,
      anchor: best.anchor,
      first: Math.max(1, best.anchor - 2),
      last: best.anchor + 3,
      reason: 'Source matched a distinct part of the question',
      moduleHint: true,
      follow: false,
      depth: 1,
    });
  }
  return chosen;
}
