import { visibleWordings, wordingTargets } from './authored-labels.js';
import { maskedText } from '../security/credentials.js';
// A passage posting is only a candidate. Always compare the complete normalized
// value at the original line before passing a location to the assistant.
export const normalizeWording = (s) => s.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
export function wordingKey(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return 'tcwording' + (hash >>> 0).toString(36);
}
const markup = /\.(?:html?|[jt]sx|svelte|vue|astro|php|xml|cshtml|erb|ejs|twig)$/i;
const literal =
  /"([^"\\\r\n]{1,180})"|'([^'\\\r\n]{1,180})'|\x60([^\x60\\\r\n\${}]{1,180})\x60|>([^<>{}\r\n]{1,180})(?=<)/g;
function decodeText(s) {
  return s.includes('&')
    ? s.replace(
        /&(amp|lt|gt|quot|apos|nbsp);/g,
        (_, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[n],
      )
    : s;
}
export function visitWordings(doc, rows, first, last, visit) {
  const isMarkup = markup.test(doc.file);
  for (let i = first; i <= last; i++) {
    const row = rows[i];
    if (/^\s*(?:\/\/|\/\*|<!--|#\s)/.test(row)) continue;
    for (const match of row.matchAll(literal)) {
      const value = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (match[4] && !isMarkup) continue;
      const key = normalizeWording(isMarkup ? decodeText(value) : value);
      if (key && key.length <= 160) visit(key, i, match.index + 2);
    }
    // A static text node on its own line, including one at a passage boundary.
    if (
      isMarkup &&
      row.length <= 240 &&
      i > 0 &&
      i + 1 < rows.length &&
      />\s*$/.test(rows[i - 1]) &&
      /^\s*</.test(rows[i + 1]) &&
      /^[^<>{}]+$/.test(row)
    ) {
      const value = normalizeWording(decodeText(row));
      if (value && value.length <= 160) visit(value, i, row.search(/\S/u) + 1);
    }
  }
}
const supporting =
  /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?|docs?|examples?)\/|\.(?:spec|test)\.[^/]+$|\.(?:md|txt)$/i;
const scaffolding = new Set(
  'rename replace reword relabel update switch use button label caption heading title text wording called named marked instead rather place say says read display put something page section under within called following into'.split(
    ' ',
  ),
);

function wordingBlocks(search, key, terms) {
  const limit = 96;
  let blocks;
  if (search.db) {
    const sql = search.db.prepare(
      'SELECT rowid FROM passage WHERE passage MATCH ? ORDER BY rank LIMIT ?',
    );
    const lookup = (q) => sql.all(q, limit + 1).map((r) => Number(r.rowid));
    const all = lookup(key);
    // For a common caption also reserve room for passages naming the screen.
    const located =
      all.length > limit && terms.length
        ? lookup(
            key +
              ' AND (' +
              terms.flatMap((t) => ['"' + t + '"', '"tcpath' + t + '"']).join(' OR ') +
              ')',
          )
        : [];
    blocks = [...new Set([...located, ...all])];
  } else {
    blocks = [];
    const contextual = [];
    for (const [i, b] of search.blocks.entries())
      if (b?.words.has(key)) {
        if (blocks.length <= limit) blocks.push(i + 1);
        if (
          contextual.length <= limit &&
          terms.some((t) => b.words.has(t) || b.words.has('tcpath' + t))
        )
          contextual.push(i + 1);
      }
    blocks = [...new Set([...contextual, ...blocks])];
  }
  return {
    candidates: blocks.slice(0, limit).map((id) => search.blocks[id - 1]),
    capped: blocks.length > limit,
  };
}
export function precedingHeading(rows, hit) {
  if (rows.length < hit.anchor) return null;
  const last = hit.anchor - 1;
  for (let i = last; i >= Math.max(0, last - 32); i--) {
    const row =
      i === last ? rows[i].slice(Math.max(0, hit.column - 2049), hit.column - 1) : rows[i].slice(-2048);
    // A heading across a closed section may describe a different control.
    const local = row.split(/<\/(?:section|article|fieldset|main|dialog|template)\s*>/i);
    const segment = local.at(-1);
    const matches = [
      ...segment.matchAll(
        /<h([1-6])\b[^>]{0,160}>([^<>{}\r\n]{1,80})<\/h\1\s*>|<legend\b[^>]{0,160}>([^<>{}\r\n]{1,80})<\/legend\s*>/gi,
      ),
    ];
    const match = matches.at(-1);
    if (match) {
      const name = decodeText(match[2] ?? match[3]).trim();
      return name && maskedText(name) === name ? name : null;
    }
    if (local.length > 1) return null;
  }
  return null;
}
export function findWording(
  search,
  value,
  contextTerms,
  { excluded, anchors, tokenize, everywhere, named },
) {
  const wanted = normalizeWording(value),
    key = wordingKey(wanted);
  const captionTerms = new Set(tokenize(wanted));
  const terms = contextTerms.filter((t) => !scaffolding.has(t) && !captionTerms.has(t)).slice(0, 24);
  // Typing a different replacement leaves the captured location and its screen cues intact.
  // Scoped selections and exclusions are evaluated independently.
  const cache = !named && !excluded.size && !anchors.size ? search.wordingCache : null;
  const cacheKey = cache && JSON.stringify([wanted, [...terms].sort(), everywhere]);
  const previous = cache?.get(cacheKey);
  if (previous) return structuredClone(previous);
  const { candidates, capped } = named
    ? { candidates: [{ doc: named, first: 0, last: search.rows(named).length - 1 }], capped: false }
    : wordingBlocks(search, key, terms);
  const hits = [];
  for (const { doc, first, last } of candidates) {
    if (hits.length >= 256) break;
    if (excluded.has(doc.file)) continue;
    const rows = search.rows(doc);
    if (!rows) continue;
    visitWordings(doc, rows, first, last, (found, line, column) => {
      if (found !== wanted || hits.length >= 256) return;
      const signals = new Map();
      for (const t of terms) if (doc.words.has(t)) signals.set(t, 3);
      for (let at = Math.max(0, line - 8); at <= Math.min(rows.length - 1, line + 4); at++) {
        const strength = 2 / (1 + Math.abs(line - at) / 3);
        const nearby =
          at === line
            ? rows[at].slice(Math.max(0, column - 257), column + 255)
            : rows[at].slice(0, 512);
        for (const t of tokenize(nearby))
          if (terms.includes(t)) signals.set(t, Math.max(signals.get(t) ?? 0, strength));
      }
      hits.push({ doc, file: doc.file, anchor: line + 1, column, signals });
    });
  }
  if (!hits.length) return { hits: [], capped };
  const wording = visibleWordings(search, hits);
  if (!wording.length) return { hits: [], internalOnly: true, capped };
  if (wording.some((h) => anchors.has(h.file))) return { hits: [], anchored: true, capped };
  const product = wording.filter((h) => !supporting.test(h.file));
  const pool = product.length ? product : wording;
  // Evidence shared by every candidate cannot distinguish two screens.
  const counts = new Map();
  for (const hit of pool) for (const t of hit.signals.keys()) counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const hit of pool) {
    hit.score = 0;
    for (const [t, strength] of hit.signals)
      hit.score += strength * Math.log1p((pool.length - counts.get(t)) / counts.get(t));
  }
  pool.sort(
    (a, b) =>
      b.score - a.score || a.file.localeCompare(b.file) || a.anchor - b.anchor || a.column - b.column,
  );
  const close = pool.filter((h) => h.score >= pool[0].score * 0.75);
  const limited =
    capped || hits.length >= 256 || (!named && (search.snapshot.partial || search.unreadable > 0));
  let choices;
  const targets = wordingTargets(close);
  if (!everywhere && !limited && product.length && targets.length >= 2 && targets.length <= 4) {
    const options = targets.map((hit) => {
      return {
        file: hit.file,
        captureHash: hit.doc.meta.hash,
        line: hit.anchor,
        column: hit.column,
        label: markup.test(hit.file) ? precedingHeading(search.rows(hit.doc) ?? [], hit) : null,
      };
    });
    if (
      options.every((o) => o.label) &&
      new Set(options.map((o) => normalizeWording(o.label))).size === options.length
    )
      choices = options;
  }
  const result = {
    choices,
    everywhere: everywhere && close.length > 1,
    hits: close.slice(0, everywhere ? 12 : 4).map(({ file, anchor, column, score }) => ({
      file,
      anchor,
      column,
      score: 100 + score,
      reason: 'Current wording in source',
    })),
    ambiguous: !everywhere && targets.length > 1,
    capped: limited || (everywhere && close.length > 12),
    supportingOnly: !product.length,
  };
  if (cache) {
    if (cache.size >= 24) cache.delete(cache.keys().next().value);
    cache.set(cacheKey, structuredClone(result));
  }
  return result;
}

export function wordingNotes(match) {
  const notes = [];
  if (match.internalOnly)
    notes.push('The text matched markup details. Its use as a displayed label could not be verified.');
  if (match.capped)
    notes.push(
      'The search reached its limit for this wording. Check for additional matching locations before editing.',
    );
  if (match.everywhere)
    notes.push(
      'The request covers multiple occurrences. Verify the requested scope before reporting the change complete.',
    );
  if (match.ambiguous)
    notes.push(
      'The current wording matches more than one place. Use the selected item or screen name to distinguish them. If it is still unclear, ask which one the person means before editing.',
    );
  if (match.supportingOnly)
    notes.push(
      'The matching text was found in supporting files. Confirm where the application displays it.',
    );
  return notes;
}
