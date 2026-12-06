import { TextLines } from './line-edits.js';
import { lineAt } from './literal-search.js';
import { linesOf } from './files.js';

export function requestWords(task) {
  const common = new Set(
    'the this that with file files change please what from and can should selected for explain'.split(
      ' ',
    ),
  );
  return [...new Set((task ?? '').toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [])]
    .filter((t) => !common.has(t) && t.length <= 64)
    .slice(0, 16);
}
// The ledger can refer to a complete file without holding every selected line
// from a many-file request in memory. Only genuine, complete lines are sampled.
export function wholeFileRows(text, terms, anchors) {
  const doc = new TextLines(text);
  let best = 1,
    score = 0;
  if (terms.length) {
    const matches = new Map(),
      pattern = new RegExp(terms.join('|'), 'giu');
    let hit,
      count = 0;
    while (count++ < 4096 && (hit = pattern.exec(doc.text))) {
      const n = lineAt(doc, hit.index),
        term = hit[0].toLowerCase();
      const row = matches.get(n) ?? { words: new Set(), score: 0 };
      if (!row.words.has(term)) {
        row.words.add(term);
        row.score += Math.min(24, term.length);
        matches.set(n, row);
      }
      if (row.score > score) {
        score = row.score;
        best = n + 1;
      }
    }
  }
  if (text.length < 96 * 1024 && doc.count < 12000) return { lines: linesOf(text), preferred: best };
  const centres = [...new Set([best, ...anchors, 1, doc.count])].filter(
    (n) => n >= 1 && n <= doc.count,
  );
  const lines = { length: doc.count },
    available = [];
  let kept = 0;
  function add(n) {
    if (n < 1 || n > doc.count || Object.hasOwn(lines, n - 1)) return;
    const length = doc.end(n - 1) - doc.starts[n - 1];
    if (length > 96 * 1024 - kept || available.length >= 512) return;
    lines[n - 1] = Buffer.from(doc.line(n - 1)).toString('utf8');
    kept += length;
    available.push(n);
  }
  centres.forEach(add);
  for (let radius = 1; radius <= 80; radius++)
    for (const n of centres) {
      add(n - radius);
      add(n + radius);
    }
  return { lines, available: available.sort((a, b) => a - b), preferred: best };
}
