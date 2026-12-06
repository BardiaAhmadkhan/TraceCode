// Public columns are one-based UTF-16 positions with an exclusive end.
// Internally every window uses zero-based string offsets. Budgets count UTF-8 bytes.
export const splitCharacter = (text, at) =>
  at > 0 &&
  at < text.length &&
  text.charCodeAt(at) >= 0xdc00 &&
  text.charCodeAt(at) <= 0xdfff &&
  text.charCodeAt(at - 1) >= 0xd800 &&
  text.charCodeAt(at - 1) <= 0xdbff;

const logicalBreak = /\r\n|[\r\n\u2028\u2029]/u;
export function isSourceAnchor(text) {
  if (
    typeof text !== 'string' ||
    text.length > 240 ||
    !text.trim() ||
    !text.isWellFormed() ||
    text.includes('\0')
  )
    return false;
  const parts = text.split(logicalBreak);
  return parts.length <= 4 && parts[0].length > 0 && parts.at(-1).length > 0;
}

export function lineAt(doc, offset) {
  let lo = 0,
    hi = doc.count;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (doc.starts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
}

// All offsets refer to the live document. Match multi-line literals against
// logical rows without allocating a second normalized copy of a large file.
export function locateSourceAnchor(doc, display, anchor) {
  const parts = anchor.split(logicalBreak);
  let pivot = 0;
  for (let i = 1; i < parts.length; i++)
    if (parts[i].trim().length > parts[pivot].trim().length) pivot = i;
  const needle = parts[pivot];
  const candidates = [];
  let unique;
  for (let pos = display.indexOf(needle); pos >= 0;) {
    const row = lineAt(doc, pos),
      first = row - pivot,
      last = first + parts.length - 1;
    let start = pos,
      valid;
    if (parts.length === 1) {
      valid = true;
      pos = display.indexOf(needle, pos + 1);
    } else {
      // For a multi-line pattern there is only one possible alignment on a
      // pivot row. Check that alignment even if the seed occurs twice there.
      pos = display.indexOf(needle, doc.after(row));
      if (first < 0 || last >= doc.count) continue;
      start = doc.end(first) - parts[0].length;
      valid =
        start >= doc.starts[first] &&
        parts.every((part, i) => {
          const from = i ? doc.starts[first + i] : start,
            end = from + part.length;
          return (
            (i === parts.length - 1 ? end <= doc.end(first + i) : end === doc.end(first + i)) &&
            display.startsWith(part, from)
          );
        });
    }
    if (!valid) continue;
    if (candidates.length === 8) return { status: 'ambiguous', candidates, more: true };
    const point = { line: first + 1, column: start - doc.starts[first] + 1 };
    candidates.push(point);
    if (candidates.length === 1) {
      const end = (parts.length === 1 ? start : doc.starts[last]) + parts.at(-1).length;
      unique = { ...point, start, end, last: last + 1, endColumn: end - doc.starts[last] + 1 };
    }
  }
  if (!candidates.length) return { status: 'not_found' };
  if (candidates.length > 1) return { status: 'ambiguous', candidates, more: false };
  return unique;
}

// Move toward a character boundary as far as a byte allowance permits. The
// search only examines strings as long as the allowance, even on a 2 MiB line.
export function fitUtf8(text, from, bound, allowance) {
  const forward = bound >= from,
    direction = forward ? 1 : -1;
  const size = (n) =>
    Buffer.byteLength(forward ? text.slice(from, from + n) : text.slice(from - n, from));
  let low = 0,
    high = Math.min(Math.abs(bound - from), Math.max(0, allowance));
  if (size(high) <= allowance) low = high;
  else
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (size(middle) <= allowance) low = middle;
      else high = middle - 1;
    }
  const result = from + direction * low;
  return splitCharacter(text, result) ? result - direction : result;
}

export const lineHeader = (line, start, end, length) =>
  start === 0 && end === length ? line + ' | ' : line + ':' + (start + 1) + '..' + (end + 1) + ' | ';

function around(text, first, last, left, right, allowance) {
  const available = Math.max(0, allowance - Buffer.byteLength(text.slice(first, last)));
  let start = fitUtf8(text, first, left, Math.floor(available * 0.4));
  const end = fitUtf8(text, last, right, available - Buffer.byteLength(text.slice(start, first)));
  // Return unused space at the right edge to the preceding source.
  if (end === right)
    start = fitUtf8(text, first, left, available - Buffer.byteLength(text.slice(last, end)));
  return { start, end };
}
export function columnWindows(text, points, allowance) {
  const groups = [];
  // Keep close anchors together. A chain of nearby observations may never
  // force a multi-kilobyte excerpt simply to include its first and last points.
  for (const p of points.filter((p) => p.column != null).toSorted((a, b) => a.column - b.column)) {
    let start = Math.min(p.column - 1, text.length - 1);
    if (start < 0 || p.column > text.length + 1 || !Number.isSafeInteger(p.column)) continue;
    if (splitCharacter(text, start)) start--;
    const end = start + (text.codePointAt(start) > 0xffff ? 2 : 1);
    const group = groups.at(-1);
    const radius = Math.floor(allowance / 2);
    if (
      group &&
      end - group.first <= radius &&
      Buffer.byteLength(text.slice(group.first, end)) <= radius
    ) {
      group.last = end;
      group.points.push(p);
    } else groups.push({ first: start, last: end, points: [p] });
  }
  let left = 0;
  return groups.map((group, i) => {
    const next = groups[i + 1];
    let right = next ? Math.floor((group.last + next.first) / 2) : text.length;
    if (splitCharacter(text, right)) right--;
    const core = around(text, group.first, group.last, left, right, allowance);
    const context = around(text, group.first, group.last, left, right, Math.max(384, allowance * 3));
    left = right;
    return { points: group.points, core, context };
  });
}

export function displayWindow(text, column) {
  if (text.length <= 900) return { start: 0, end: text.length };
  let first = Math.min(column - 1, text.length - 1);
  if (splitCharacter(text, first)) first--;
  const last = first + (text.codePointAt(first) > 0xffff ? 2 : 1);
  return around(text, first, last, 0, text.length, 320);
}
