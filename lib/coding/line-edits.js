import { fitUtf8, isSourceAnchor, locateSourceAnchor, splitCharacter } from './source-windows.js';
import { maskedText } from '../security/credentials.js';
import { alignLines, relocateEdits } from './line-alignment.js';
import { fileLimit } from './files.js';

const defaultBreaks = /\r\n|[\r\n\u2028\u2029]/g;
const readLimit = 24000;

// Offsets refer to the original UTF-16 string. The extra point at EOF allows a read
// of an empty final line to carry evidence too.
export class TextLines {
  constructor(text, breaks = defaultBreaks) {
    this.bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    this.text = this.bom ? text.slice(1) : text;
    let count = 1;
    for (const _ of this.text.matchAll(breaks)) count++;
    this.starts = new Uint32Array(count);
    let i = 1;
    for (const m of this.text.matchAll(breaks)) this.starts[i++] = m.index + m[0].length;
    this.count = count;
    this.cost = 2 * this.text.length + this.starts.byteLength;
  }
  after(i) {
    return this.starts[i + 1] ?? this.text.length + 1;
  }
  end(i) {
    if (i === this.count - 1) return this.text.length;
    const next = this.starts[i + 1];
    return (
      next - (this.text.charCodeAt(next - 1) === 10 && this.text.charCodeAt(next - 2) === 13 ? 2 : 1)
    );
  }
  line(i) {
    return this.text.slice(this.starts[i], this.end(i));
  }
  ending(i) {
    return i >= 0 && i < this.count - 1 ? this.text.slice(this.end(i), this.starts[i + 1]) : '';
  }
  apply(edits) {
    const parts = [this.bom];
    let cursor = 0,
      separator = '',
      emitted = false;
    const emit = (value, after) => {
      if (emitted) parts.push(separator);
      parts.push(value);
      separator = after;
      emitted = true;
    };
    const fallback = this.ending(0) || '\n';
    const original = (start, end) => {
      if (start < end)
        emit(
          this.text.slice(this.starts[start], this.end(end - 1)),
          this.ending(end - 1) || this.ending(end - 2) || fallback,
        );
    };
    for (const { start, end, lines } of edits) {
      original(cursor, start);
      const local = this.ending(start) || this.ending(start - 1) || fallback;
      for (let i = 0; i < lines.length; i++) {
        const old = start + Math.min(i, end - start - 1);
        emit(lines[i], this.ending(old) || local);
      }
      cursor = end;
    }
    original(cursor, this.count);
    const text = parts.join('');
    if (Buffer.byteLength(text) > fileLimit)
      throw Error('The resulting file exceeds the editor’s 2 MiB limit.');
    return text;
  }
}

function cover(intervals, start, end) {
  if (end <= start) return;
  let first = intervals.findIndex((r) => r[1] >= start);
  if (first === -1) first = intervals.length;
  let last = first;
  while (last < intervals.length && intervals[last][0] <= end) {
    start = Math.min(start, intervals[last][0]);
    end = Math.max(end, intervals[last][1]);
    last++;
  }
  intervals.splice(first, last - first, [start, end]);
  // Keep memory bounded even for isolated reads across a highly fragmented file.
  if (intervals.length > 512) intervals.splice(first === 0 ? intervals.length - 1 : 0, 1);
}

function normalizedEdits(raw, entry) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 64)
    throw Error('Choose between one and 64 line edits for this file.');
  const doc = entry.doc;
  let bytes = 0;
  const edits = raw
    .map(({ first, last, lines }) => {
      const start = first - 1,
        end = last;
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        start < 0 ||
        end < start ||
        end > doc.count ||
        !Array.isArray(lines) ||
        lines.length > 4096 ||
        lines.some((v) => typeof v !== 'string' || /[\r\n\u2028\u2029\0]/.test(v))
      )
        throw Error('Use complete, one-based line ranges with a list of replacement lines.');
      if (start === end && !lines.length) throw Error('Supply at least one line for an insertion.');
      const low = start === end ? Math.max(0, start - 1) : start,
        high = start === end ? Math.min(doc.count, end + 1) : end;
      if (!entry.coverage.some(([lo, hi]) => lo <= doc.starts[low] && hi >= doc.after(high - 1)))
        throw Error(
          'Read the complete lines being edited, including both neighbors of an insertion when present.',
        );
      for (const line of lines) bytes += Buffer.byteLength(line) + 1;
      if (bytes > fileLimit + 1) throw Error('The proposed edit is too large.');
      return { start, end, lines };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < edits.length; i++)
    if (edits[i].start < edits[i - 1].end || edits[i].start === edits[i - 1].start)
      throw Error('Combine overlapping edits into one range.');
  return edits;
}

export class LineReads {
  constructor({ limit = 16 * 1024 * 1024, revisions = 32, witnesses, privacy } = {}) {
    this.witnesses = witnesses;
    this.privacy = privacy;
    this.limit = limit;
    this.revisions = revisions;
    this.cost = 0;
    this.entries = new Map();
    this.selection = new Map();
  }
  remember(file, source) {
    const key = file + '\0' + source.hash;
    let entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      if (this.privacy && entry.privacyRevision !== this.privacy.revision) {
        this.cost -= entry.cost;
        entry.display = this.privacy.conceal(this.privacy.observe(entry.doc.text, source.hash));
        entry.cost = entry.doc.cost + (entry.display === entry.doc.text ? 0 : entry.display.length * 2);
        entry.privacyRevision = this.privacy.revision;
        this.cost += entry.cost;
      }
    } else {
      const doc = new TextLines(source.text),
        display = this.privacy
          ? this.privacy.conceal(this.privacy.observe(doc.text, source.hash))
          : maskedText(doc.text);
      entry = {
        doc,
        display,
        privacyRevision: this.privacy?.revision,
        coverage: [],
        cost: doc.cost + (display === doc.text ? 0 : display.length * 2),
      };
      this.cost += entry.cost;
    }
    this.entries.set(key, entry);
    while (this.entries.size > this.revisions || this.cost > this.limit) {
      const [old, expired] = this.entries.entries().next().value;
      this.entries.delete(old);
      this.cost -= expired.cost;
    }
    return entry;
  }
  basis(file, hash) {
    const entry = this.entries.get(file + '\0' + hash);
    return entry && { hash, text: entry.doc.bom + entry.doc.text };
  }
  expose(file, source, rows) {
    if (!rows.length) return;
    const entry = this.remember(file, source),
      doc = entry.doc;
    for (const row of rows) {
      const i = row.line - 1;
      if (i < 0 || i >= doc.count) continue;
      for (const part of row.parts) {
        const start = doc.starts[i] + part.column - 1,
          stop = start + part.text.length;
        if (stop <= doc.end(i) && doc.text.slice(start, stop) === part.text)
          cover(entry.coverage, start, part.completeEnd && stop === doc.end(i) ? doc.after(i) : stop);
      }
    }
  }
  prime(ranges, read, fragments = []) {
    const files = new Map();
    function collect(list, field) {
      for (const r of list ?? []) {
        if (!files.has(r.file)) files.set(r.file, { ranges: [], fragments: [], hash: r.hash });
        files.get(r.file)[field].push(r);
      }
    }
    collect(fragments, 'fragments');
    collect(ranges, 'ranges');
    let loaded = 0,
      attempts = 0;
    for (const [file, shown] of files) {
      if (attempts++ >= this.revisions || loaded >= this.limit) break;
      let source;
      try {
        source = read(file, shown.hash);
      } catch {
        continue;
      }
      if (source.hash !== shown.hash) continue;
      const entry = this.remember(file, source),
        doc = entry.doc;
      loaded += doc.cost;
      this.selection.set(file, source.hash);
      for (const r of shown.ranges) {
        if (
          r.hash !== source.hash ||
          !Number.isSafeInteger(r.first) ||
          !Number.isSafeInteger(r.last) ||
          r.first < 1 ||
          r.last < r.first ||
          r.last > doc.count
        )
          continue;
        cover(entry.coverage, doc.starts[r.first - 1], doc.after(r.last - 1));
        for (let i = r.first - 1; this.witnesses && i < r.last; i++)
          this.witnesses.show(file, source.hash, {
            line: i + 1,
            text: entry.display.slice(doc.starts[i], doc.end(i)),
          });
      }
      for (const f of shown.fragments) {
        const i = f.line - 1;
        if (
          f.hash !== source.hash ||
          !Number.isSafeInteger(f.line) ||
          i < 0 ||
          i >= doc.count ||
          !Number.isSafeInteger(f.column) ||
          !Number.isSafeInteger(f.endColumn) ||
          f.column < 1 ||
          f.endColumn <= f.column
        )
          continue;
        const start = doc.starts[i] + f.column - 1,
          stop = doc.starts[i] + f.endColumn - 1;
        if (
          stop > doc.end(i) ||
          splitCharacter(entry.display, start) ||
          splitCharacter(entry.display, stop)
        )
          continue;
        const endsLine = stop === doc.end(i);
        cover(entry.coverage, start, endsLine ? doc.after(i) : stop);
        this.witnesses?.show(file, source.hash, {
          line: f.line,
          column: f.column,
          text: entry.display.slice(start, stop),
          endsLine,
          focusColumn: f.focusColumn,
          selected: true,
        });
      }
    }
  }
  readAtText(file, source, anchor, lines, byteBudget) {
    if (!isSourceAnchor(anchor))
      throw Error('Use up to four lines of literal source text, up to 240 characters.');
    const { doc, display } = this.remember(file, source);
    if (this.privacy && this.privacy.conceal(maskedText(anchor)) !== anchor)
      return { file, status: 'not_found' };
    const searchable = anchor.includes('█')
      ? (this.privacy?.searchableText(doc.text) ?? maskedText(doc.text, undefined, true))
      : display;
    const match = locateSourceAnchor(doc, searchable, anchor);
    if (match.status) return { file, ...match };
    const lineStart = doc.starts[match.line - 1];
    let begin = lineStart;
    if (fitUtf8(display, lineStart, match.end, byteBudget) < match.end) {
      begin = fitUtf8(
        display,
        match.start,
        lineStart,
        Math.min(120, byteBudget - Buffer.byteLength(anchor)),
      );
      if (splitCharacter(doc.text, begin)) begin++;
    }
    const result = this.read(file, source, {
      line: match.line,
      lines: Math.max(lines, match.last - match.line + 1),
      column: begin - lineStart + 1,
      byteBudget,
    });
    return {
      ...result,
      matchColumn: match.column,
      ...(match.last !== match.line && { matchEnd: { line: match.last, column: match.endColumn } }),
    };
  }
  read(file, source, { line = 1, lines = 100, column = 1, byteBudget = readLimit } = {}) {
    const entry = this.remember(file, source),
      doc = entry.doc;
    if (
      !Number.isSafeInteger(line) ||
      line < 1 ||
      !Number.isSafeInteger(column) ||
      column < 1 ||
      !Number.isSafeInteger(lines) ||
      lines < 1 ||
      lines > 250
    )
      throw Error('Choose a valid source window.');
    const meta = { file, hash: source.hash, totalLines: doc.count, first: line, column };
    if (line > doc.count) return { ...meta, last: line - 1, text: '', next: null };
    const start = doc.starts[line - 1] + column - 1;
    if (start > doc.end(line - 1)) throw Error('The starting column is beyond this line.');
    if (splitCharacter(doc.text, start)) throw Error('Choose a column at the start of a character.');
    let left = Math.min(readLimit, Math.max(8, byteBudget)),
      through = start,
      last = line - 1,
      next = null;
    const parts = [];
    for (let i = line - 1; i < Math.min(doc.count, line - 1 + lines); i++) {
      if (parts.length) {
        if (left <= 1) {
          next = { line: i + 1, column: 1 };
          break;
        }
        left--;
      }
      const begin = i === line - 1 ? start : doc.starts[i],
        end = doc.end(i);
      let stop = fitUtf8(entry.display, begin, end, left);
      if (splitCharacter(doc.text, stop)) stop--;
      if (stop === begin && begin < end && parts.length) {
        next = { line: i + 1, column: begin - doc.starts[i] + 1 };
        break;
      }
      const part = entry.display.slice(begin, stop);
      parts.push(part);
      left -= Buffer.byteLength(part);
      last = i + 1;
      if (stop < end) {
        through = stop;
        next = { line: i + 1, column: stop - doc.starts[i] + 1 };
        break;
      }
      through = doc.after(i);
    }
    cover(entry.coverage, start, through);
    this.witnesses?.show(file, source.hash, {
      line,
      column,
      text: parts.join('\n'),
      endsLine: through >= doc.end(last - 1),
    });
    return {
      ...meta,
      last,
      text: parts.join('\n'),
      next: next ?? (last < doc.count ? { line: last + 1, column: 1 } : null),
    };
  }
  changesUnread(file, hash, proposed) {
    const entry = this.entries.get(file + '\0' + hash);
    if (!entry) return false;
    const { doc, coverage } = entry;
    if (coverage.length === 1 && coverage[0][0] === 0 && coverage[0][1] >= doc.text.length + 1)
      return false;
    const next = new TextLines(proposed);
    let interval = 0,
      at = 0;
    // If even a subsequence cannot contain the unexposed lines in their original order,
    // the full-file proposal necessarily touches material outside the supplied evidence.
    for (let i = 0; i < doc.count; i++) {
      const start = doc.starts[i],
        end = doc.after(i);
      while (interval < coverage.length && coverage[interval][1] <= start) interval++;
      const covered = coverage[interval];
      if (covered && covered[0] <= start && covered[1] >= end) continue;
      const line = doc.line(i);
      if (!line.trim()) continue;
      while (at < next.count && next.line(at) !== line) at++;
      if (at === next.count) return true;
      at++;
    }
    return false;
  }
  plan(file, base, raw, current) {
    const hash = base === 'selection' ? this.selection.get(file) : base,
      key = file + '\0' + hash;
    const entry = this.entries.get(key);
    if (!entry) throw Error('Read the current file lines to get a fresh edit basis.');
    this.entries.delete(key);
    this.entries.set(key, entry);
    let edits = normalizedEdits(raw, entry),
      doc = entry.doc;
    const rebased = hash !== current.hash;
    if (rebased) {
      doc = new TextLines(current.text);
      edits = relocateEdits(edits, alignLines(entry.doc, doc));
    }
    return { text: doc.apply(edits), rebased, editedRanges: edits.length };
  }
  carry(file, before, source, changes) {
    const prior = this.entries.get(file + '\0' + before);
    if (!prior?.coverage.length || this.privacy?.active || before === source.hash) return;
    const current = this.remember(file, source);
    if (
      this.privacy?.active ||
      prior.display !== prior.doc.text ||
      current.display !== current.doc.text
    )
      return;
    let oldLine = 0,
      newLine = 0,
      interval = 0;
    const copy = (count) => {
      if (count <= 0) return;
      const a = prior.doc.starts[oldLine],
        b = prior.doc.after(oldLine + count - 1);
      const c = current.doc.starts[newLine],
        d = current.doc.after(newLine + count - 1);
      // Both ends include the original terminator or the same virtual EOF witness.
      // Even an equal-looking duplicate cannot inherit evidence from a different position.
      if (
        b - a === d - c &&
        b > prior.doc.text.length === d > current.doc.text.length &&
        prior.doc.text.slice(a, b) === current.doc.text.slice(c, d)
      ) {
        while (interval < prior.coverage.length && prior.coverage[interval][1] <= a) interval++;
        for (let i = interval; i < prior.coverage.length && prior.coverage[i][0] < b; i++) {
          const [lo, hi] = prior.coverage[i];
          cover(current.coverage, c + Math.max(a, lo) - a, c + Math.min(b, hi) - a);
        }
      }
    };
    for (const { first, last, added } of changes) {
      const unchanged = first - 1 - oldLine;
      copy(unchanged);
      oldLine = last;
      newLine += unchanged + added;
    }
    copy(prior.doc.count - oldLine);
  }
  clear() {
    this.entries.clear();
    this.selection.clear();
    this.cost = 0;
  }
}
