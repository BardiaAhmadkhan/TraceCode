import { randomBytes } from 'node:crypto';
import { mentionedSources } from './source-links.js';

const rowKey = (file, hash, line) => JSON.stringify([file, hash, line]);
const rowCost = (r) =>
  144 + 2 * r.file.length + r.parts.reduce((n, s) => n + 48 + s.text.length * 2, 0);
const end = (p) => p.column + p.text.length;
function clip(part, focus, length = 0) {
  const at = (focus ?? part.column) - part.column;
  const inPart = at >= 0 && at < part.text.length;
  const marked = inPart ? Math.min(length, part.text.length - at) : 0;
  let start = inPart ? Math.max(0, at - 44) : 0;
  let stop = Math.min(part.text.length, Math.max(start + 150, inPart ? at + marked + 42 : 0));
  if (start > 0 && /[\uDC00-\uDFFF]/.test(part.text[start])) start--;
  if (stop < part.text.length && /[\uD800-\uDBFF]/.test(part.text[stop - 1])) stop++;
  return {
    column: part.column + start,
    ...(marked > 0 && { highlight: { start: at - start, length: marked } }),
    text: part.text.slice(start, stop),
    completeEnd: part.completeEnd && stop === part.text.length,
  };
}

// Only bytes disclosed through the assistant's own brief or tools enter this book.
export class SourceWitnesses {
  constructor({ bytes = 768 * 1024, rows = 4096 } = {}) {
    this.limit = bytes;
    this.maxRows = rows;
    this.rows = new Map();
    this.bytes = 0;
  }
  show(
    file,
    hash,
    { line, column = 1, text, endsLine = true, focusColumn, focusLength = 0, selected = false },
  ) {
    const pieces = text.split('\n');
    for (let i = 0; i < pieces.length; i++) {
      const number = line + i,
        key = rowKey(file, hash, number);
      const row = this.rows.get(key) ?? { file, hash, line: number, parts: [] };
      if (this.rows.delete(key)) this.bytes -= rowCost(row);
      const p = {
        column: i ? 1 : column,
        // Detach slices from potentially multi-megabyte source strings before caching them.
        text: Buffer.from(pieces[i]).toString(),
        completeEnd: i < pieces.length - 1 || endsLine,
        ...(selected && { selected: true }),
      };
      if (
        i === 0 &&
        Number.isSafeInteger(focusColumn) &&
        focusColumn >= p.column &&
        (focusColumn < end(p) || (p.completeEnd && focusColumn === end(p)))
      ) {
        p.focus = focusColumn;
        p.focusLength = focusLength;
        row.focus = focusColumn;
        row.focusLength = focusLength;
      }
      const merged = [];
      for (const s of [...row.parts, p].sort((a, b) => a.column - b.column)) {
        const last = merged.at(-1);
        if (!last || s.column > end(last)) {
          merged.push({ ...s });
          continue;
        }
        if (s.focus !== undefined && (s.selected || last.focus === undefined || !last.selected)) {
          last.focus = s.focus;
          last.focusLength = s.focusLength;
        }
        if (s.selected) last.selected = true;
        if (end(s) >= end(last)) {
          last.text += s.text.slice(end(last) - s.column);
          last.completeEnd ||= s.completeEnd;
        }
      }
      if (merged.length > 8) {
        const newest = merged.find((s) => s.column <= p.column && end(s) >= end(p));
        // Selection fragments share the original packet budget. Keep them when
        // ordinary search results on the same physical line rotate out.
        const saved = new Set(merged.filter((part) => part.selected).slice(0, 384));
        for (const part of merged.filter((part) => !part.selected).slice(-7)) saved.add(part);
        saved.add(newest);
        row.parts = merged.filter((part) => saved.has(part));
      } else row.parts = merged;
      this.rows.set(key, row);
      this.bytes += rowCost(row);
      while (this.bytes > this.limit || this.rows.size > this.maxRows) {
        const [k, old] = this.rows.entries().next().value;
        this.rows.delete(k);
        this.bytes -= rowCost(old);
      }
    }
  }
  rowsFor(file, hash) {
    return [...this.rows.values()].filter((r) => r.file === file && r.hash === hash);
  }
  variants(file, line, column) {
    const found = [];
    for (const row of this.rows.values()) {
      if (row.file !== file || row.line !== line) continue;
      const seen = row.parts.filter(
        (p) =>
          column === null ||
          column === undefined ||
          (column >= p.column && (column < end(p) || (p.completeEnd && column === end(p)))),
      );
      if (!seen.length) continue;
      const focus = column ?? row.focus;
      const part =
        seen.find(
          (p) => focus >= p.column && (focus < end(p) || (p.completeEnd && focus === end(p))),
        ) ?? seen.reduce((a, b) => (a.text.length >= b.text.length ? a : b));
      // A line-only citation can name several distant regions. Preserve the
      // separate pieces so a later reader is not sent to an arbitrary column.
      const multiple = column == null && seen.length > 1;
      const shown = multiple
        ? [...seen]
            .sort((a, b) => Number(!!b.selected) - Number(!!a.selected) || a.column - b.column)
            .slice(0, 4)
            .sort((a, b) => a.column - b.column)
        : [part];
      const lines = [];
      for (let n = Math.max(1, line - 2); n <= line + 2; n++) {
        const near = this.rows.get(rowKey(file, row.hash, n));
        if (!near) continue;
        const parts =
          n === line ? shown : [near.parts.reduce((a, b) => (a.text.length >= b.text.length ? a : b))];
        for (const piece of parts) {
          const point =
            n === line && column != null
              ? column
              : (piece.focus ?? (n === line && !multiple ? focus : near.focus));
          const valid =
            point >= piece.column &&
            (point < end(piece) || (piece.completeEnd && point === end(piece)));
          const at = valid ? point : piece.column;
          const length = at === piece.focus ? piece.focusLength : 0;
          lines.push({
            line: n,
            ...clip(piece, at, length),
            ...(multiple && n === line && { point: at }),
          });
        }
      }
      const partial = part.column > 1 || !part.completeEnd;
      found.push({
        hash: row.hash,
        lines,
        ...(multiple
          ? { positions: seen.length }
          : column == null && partial
            ? { navigationColumn: part.focus ?? part.column }
            : {}),
      });
    }
    return { variants: found.slice(-3), omitted: Math.max(0, found.length - 3) };
  }
  citations(text, proofs) {
    const out = [];
    let bytes = Buffer.byteLength(JSON.stringify(proofs));
    for (const { file, line, column } of mentionedSources(text)) {
      const { variants, omitted } = this.variants(file, line, column);
      if (!variants.length) continue;
      let proof = proofs.find(
        (p) =>
          p.file === file &&
          p.line === line &&
          p.column === column &&
          p.omitted === omitted &&
          JSON.stringify(p.variants) === JSON.stringify(variants),
      );
      if (!proof) {
        proof = { id: randomBytes(10).toString('hex'), file, line, column, variants, omitted };
        const size = Buffer.byteLength(JSON.stringify(proof)) + 1;
        if (proofs.length >= 32 || bytes + size > 64 * 1024) continue;
        proofs.push(proof);
        bytes += size;
      }
      out.push({ file, first: line, last: line, column, citation: proof.id });
    }
    return out;
  }
  clear() {
    this.rows.clear();
    this.bytes = 0;
  }
}

export function citedSource(row, snapshot, { file, line, citation }) {
  if (!row || !Number.isSafeInteger(line) || line < 1)
    throw Error('This source reference is unavailable.');
  if (Array.isArray(row.sourceProofs)) {
    const records = row.sourceProofs.filter(
      (p) => p.file === file && p.line === line && (!citation || p.id === citation),
    );
    if (records.length !== 1) throw Error('Choose a source reference from the reply.');
    const p = records[0];
    const variant = p.variants[0];
    const current =
      p.variants.length === 1 && !p.omitted && snapshot.files.get(file)?.hash === variant.hash;
    if (current && !variant.positions) {
      const column = p.column ?? variant.navigationColumn;
      return { kind: 'capture', file, line, ...(column != null && { column }) };
    }
    return {
      kind: 'excerpt',
      file,
      line,
      column: p.column,
      variants: p.variants,
      omitted: p.omitted,
      ...(current && { current: true }),
    };
  }
  const ref = row.sources?.find(
    (s) =>
      s.file === file && line >= s.first && line <= s.last && snapshot.files.get(file)?.hash === s.hash,
  );
  if (!ref)
    throw Error('The source for this reply has changed. Open the current file from Source files.');
  return { file, line };
}
