import { ProposalPrivacy } from '../security/proposal-privacy.js';
import { maskedText } from '../security/credentials.js';
// A count is a measurement of a complete verified table, never of the displayed excerpt.
export const tableFile = /\.(?:csv|tsv|json|jsonl|ndjson)$/i;
export const tableBytes = 768 * 1024;
const excessive = () => new Error('This table exceeds the local counting limit.');
const invalid = () => new Error('The file is not a complete rectangular table.');
const privateName =
  /(?:password|passwd|secret|credential|api.?key|access.?token|refresh.?token|private.?key|ssn|social.?security|social.?insurance|credit.?card|bank.?account)/i;
const headerName = /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,63}$/u;
const quantity =
  /\b(?:how many|number of|counts?\b|total(?:s)?\b|frequenc(?:y|ies)|distribution|breakdown)\b/i;
export function asksForCounts(task) {
  return typeof task === 'string' && quantity.test(task);
}

function* delimited(text, separator) {
  let row = [],
    cell = '',
    quoted = false,
    closed = false,
    used = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (ch === separator) {
      row.push(cell);
      if (row.length >= 128) throw excessive();
      cell = '';
      closed = false;
      used = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (used || cell.length || closed) {
        row.push(cell);
        yield row;
      }
      row = [];
      cell = '';
      closed = false;
      used = false;
    } else if (ch === '"' && !cell.length && !closed) {
      quoted = true;
      used = true;
    } else {
      if (closed || ch === '"') throw invalid();
      cell += ch;
      used = true;
    }
    if (cell.length > 65536) throw excessive();
  }
  if (quoted) throw invalid();
  if (used || cell.length || closed) {
    row.push(cell);
    yield row;
  }
}
function exactJSON(text) {
  const data = JSON.parse(text);
  const objects = [];
  for (const match of text.matchAll(/"(?:\\.|[^"\\])*"|[{}]/gu)) {
    if (match[0] === '{') {
      objects.push(new Set());
      continue;
    }
    if (match[0] === '}') {
      objects.pop();
      continue;
    }
    const keys = objects.at(-1);
    if (!keys) continue;
    let next = match.index + match[0].length;
    while (next < text.length && ' \n\r\t'.includes(text[next])) next++;
    if (text[next] !== ':') continue;
    const key = JSON.parse(match[0]);
    if (keys.has(key)) throw invalid();
    keys.add(key);
  }
  return data;
}
function* jsonRecords(text, lines) {
  if (lines) {
    for (const line of text.split(/\r\n?|\n/)) if (line.trim()) yield exactJSON(line);
  } else {
    const data = exactJSON(text);
    if (!Array.isArray(data)) throw invalid();
    yield* data;
  }
}
function permittedHeaders(names) {
  if (
    !names.length ||
    names.length > 128 ||
    new Set(names).size !== names.length ||
    names.some((n) => !headerName.test(n) || ['constructor', 'prototype', '__proto__'].includes(n))
  )
    throw invalid();
  if (names.some((n) => privateName.test(n)))
    throw Error('Counting is unavailable for a table with sensitive fields.');
}
function requestValues(task) {
  const words =
    String(task ?? '')
      .slice(0, 5000)
      .toLowerCase()
      .match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const phrases = new Set(),
    noise =
      /^(?:the|this|that|current|records?|rows?|file|of|are|is|in|by|on|and|an|as|to|for|a|how|many|count|with|from|give|marked)$/;
  for (let i = 0; i < Math.min(words.length, 180); i++)
    for (let n = 1; n <= 4 && i + n <= words.length; n++) {
      const term = words.slice(i, i + n).join(' ');
      if (!noise.test(term) && term.length <= 64) phrases.add(term);
    }
  return phrases;
}
const primitive = (x) =>
  x === null ||
  typeof x === 'string' ||
  typeof x === 'boolean' ||
  (typeof x === 'number' && Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x)));
export function measureTable(file, source, { task, equals = [] } = {}) {
  if (!tableFile.test(file) || Buffer.byteLength(source) > tableBytes) throw excessive();
  if (
    !Array.isArray(equals) ||
    equals.length > 6 ||
    equals.some((f) => !f || typeof f.column !== 'string' || !primitive(f.value))
  )
    throw invalid();
  const text = source.replace(/^\uFEFF/, '');
  const csv = /\.(?:tsv|csv)$/i.test(file);
  const values = csv
    ? delimited(text, /\.tsv$/i.test(file) ? '\t' : ',')
    : jsonRecords(text, /\.(?:jsonl|ndjson)$/i.test(file));
  let headers,
    columns,
    rows = 0,
    matching = 0,
    headerEvidence = !csv;
  const terms = task ? requestValues(task) : null,
    frequencies = new Map();
  function register(names) {
    permittedHeaders(names);
    headers = names;
    headerEvidence ||=
      equals.some((p) => names.includes(p.column)) ||
      names.some(
        (n) =>
          /(?:^|[_ .-])(?:id|name|type|status|state|key|code|date|price|amount|quantity|value|count|category|label|title|time|region|location|description|timestamp|total|number|flag|group|note)(?:$|[_ .-])/i.test(
            n,
          ) ||
          /^[a-z][a-z\d]*_[a-z][a-z\d_]*$/i.test(n) ||
          terms?.has(n.toLowerCase()),
      );
    columns = equals.map(({ column, value }) => {
      const i = headers.indexOf(column);
      if (i < 0) throw Error('The requested column is absent from this table.');
      if (csv && typeof value !== 'string') throw Error('CSV and TSV fields use exact text values.');
      return [i, value];
    });
  }
  for (const record of values) {
    let cells;
    if (csv) {
      if (!headers) {
        register(record);
        continue;
      }
      cells = record;
      if (cells.length !== headers.length) throw invalid();
      if (!headerEvidence)
        headerEvidence = cells.some(
          (v, i) =>
            /^[a-z][\w -]*$/i.test(headers[i]) &&
            /^(?:[+-]?\d+(?:\.\d+)?|true|false|\d{4}-\d{2}-\d{2})$/i.test(v),
        );
    } else {
      if (!record || Array.isArray(record) || typeof record !== 'object') throw invalid();
      const names = Object.keys(record);
      if (!headers) register(names);
      if (names.length !== headers.length || headers.some((k) => !Object.hasOwn(record, k)))
        throw invalid();
      cells = headers.map((k) => record[k]);
      if (cells.some((v) => !primitive(v))) throw invalid();
    }
    rows++;
    if (rows > 50000 || rows * headers.length > 320000) throw excessive();
    if (columns.every(([i, v]) => cells[i] === v)) matching++;
    if (terms)
      for (const [i, v] of cells.entries()) {
        if (v === null || String(v).length > 64 || !terms.has(String(v).toLowerCase())) continue;
        const key = JSON.stringify([i, v]),
          seen = frequencies.get(key);
        if (seen) seen.rows++;
        else if (frequencies.size < 24) frequencies.set(key, { column: headers[i], value: v, rows: 1 });
      }
  }
  if (!headers && (csv || equals.length)) throw invalid();
  if (!headerEvidence)
    throw Error(
      'The first record is ambiguous. A named header is required for a verified data-row count.',
    );
  return { rows, matching, columns: headers ?? [], equalities: [...frequencies.values()].slice(0, 6) };
}
export function prepareTables(task, ledger, docs, snapshot, read, privacy) {
  if (!asksForCounts(task)) return [];
  const tables = [],
    sources = [],
    inspected = new ProposalPrivacy();
  let remaining = 2 * tableBytes;
  for (const file of new Set(ledger.map((r) => r.file))) {
    if (!tableFile.test(file)) continue;
    const doc = docs.get(file),
      meta = snapshot.files.get(file);
    if (!doc || !meta || (privacy && privacy.conceal(file) !== file)) continue;
    if (/\.json$/i.test(file)) {
      let start = '';
      for (let i = 0; i < Math.min(12, doc.lines.length) && !start; i++)
        start = doc.lines[i]?.trimStart() ?? '';
      if (!start.startsWith('[')) continue;
    }
    const item = { file, hash: doc.hash, complete: false };
    tables.push(item);
    if (meta.size <= Math.min(remaining, tableBytes)) {
      remaining -= meta.size;
      try {
        const text = read(snapshot.origin, file, doc.hash);
        const display = inspected.observe(text, doc.hash);
        sources.push({
          item,
          text,
          masked: doc.marked || display !== text || maskedText(text) !== text,
        });
      } catch {
        /* A changed or unreadable source can only support an excerpt. */
      }
    }
    if (tables.length === 3) break;
  }
  for (const { item, text, masked } of sources) {
    if (
      masked ||
      inspected.limited ||
      inspected.conceal(text) !== text ||
      (privacy && privacy.conceal(text) !== text)
    )
      continue;
    try {
      const m = measureTable(item.file, text, { task });
      Object.assign(item, {
        complete: true,
        rows: m.rows,
        equalities: m.equalities,
        delimited: /\.(?:csv|tsv)$/i.test(item.file),
      });
    } catch {
      /* Leave malformed, oversized or private tables marked as samples. */
    }
  }
  return tables.filter((t) => inspected.conceal(t.file) === t.file);
}

export function tableLines(tables) {
  if (!tables?.length) return [];
  const out = [
    tables.some((t) => t.complete)
      ? 'Whole-file row counts. Each equality uses one named column in one file.'
      : 'Table coverage',
  ];
  for (const t of tables) {
    if (!t.complete) {
      out.push(t.file + ' · sample only. Do not infer a whole-file count from its excerpt.');
      continue;
    }
    out.push(t.file + ' · ' + t.rows + ' data rows' + (t.delimited ? ' excluding the header' : ''));
    for (const c of t.equalities)
      out.push('  ' + c.column + ' = ' + JSON.stringify(c.value) + ' → ' + c.rows + ' rows');
  }
  return out;
}
