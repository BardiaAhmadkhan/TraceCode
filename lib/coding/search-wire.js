// Search receipts and source bytes stay verbatim. Factor only exact equalities
// inside this one reply, so a client can discard every earlier reply and still
// recover each occurrence, its edit handle, revision and continuation.
const fields = [
  'fileIndex',
  'line',
  'column',
  'endLine',
  'endColumn',
  'excerptColumn',
  'text',
  'endsLine',
  'match',
  'contextFrom',
];
const known = new Set(['file', ...fields.slice(1)]);
export function compactSearchPage(value, original) {
  const hits = value.matches;
  if (
    !Array.isArray(hits) ||
    hits.length < 6 ||
    Object.keys(value).some((k) => !['matches', 'revisions', 'coverage', 'nextOffset'].includes(k))
  )
    return original;
  const files = Object.entries(value.revisions);
  const ids = new Map(files.map(([file], i) => [file, i]));
  if (hits.some((hit) => !ids.has(hit.file) || Object.keys(hit).some((key) => !known.has(key))))
    return original;

  const counts = new Map();
  for (const hit of hits) counts.set(hit.text, (counts.get(hit.text) ?? 0) + 1);
  const repeated = [...counts].filter(
    ([text, count]) =>
      typeof text === 'string' && count > 1 && text.replace(/\s+/gu, ' ').length * (count - 1) >= 32,
  );
  const excerpts = repeated.map(([text]) => text);
  const index = new Map(excerpts.map((text, i) => [text, i]));
  const field = (hit, key) => (key === 'fileIndex' ? ids.get(hit.file) : hit[key]);
  const defaults = {},
    columns = [];
  const sameLine = hits.every((hit) => hit.endLine === hit.line);
  for (const key of fields) {
    if (key === 'endLine' && sameLine) continue;
    const first = field(hits[0], key);
    if (hits.every((hit) => field(hit, key) === first)) {
      if (first !== undefined) defaults[key] = first;
    } else columns.push(key);
  }
  const dictionary = columns.includes('text') && excerpts.length > 0;
  const matches = hits.map((hit) => {
    const row = columns.map((key) => {
      const v = field(hit, key);
      if (key === 'text' && dictionary && index.has(v)) return index.get(v);
      return v ?? null;
    });
    while (row.at(-1) === null) row.pop();
    return row;
  });
  const packed = JSON.stringify({
    files,
    defaults,
    ...(sameLine && { endLineEquals: 'line' }),
    ...(dictionary && { textByIndex: excerpts }),
    columns,
    matches,
    nextOffset: value.nextOffset,
  });
  // Short or highly varied pages keep the familiar presentation. A material
  // margin pays for the extra field names in subword tokenizers.
  return packed.length + Math.max(96, original.length * 0.12) <= original.length ? packed : original;
}
