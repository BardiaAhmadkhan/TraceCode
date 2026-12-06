import { alignLines } from './line-alignment.js';
import { TextLines } from './line-edits.js';
import { fileLimit } from './files.js';
import { logical, lineAt, visibleMatch } from './literal-search.js';

const changed = () => Error('The selected occurrence changed.');
const document = (text) => new TextLines(logical(text));
function scalars(text) {
  const chars = Array.from(text),
    starts = [0];
  for (const char of chars) starts.push(starts.at(-1) + char.length);
  return { count: chars.length, line: (i) => chars[i], starts };
}
function anchor(map, i, step, n) {
  for (let k = 0; k <= 48; k++, i += step) {
    if (i < 0) return [-1, -1];
    if (i >= n) return [n, map(n)];
    try {
      return [i, map(i)];
    } catch {
      /* Only uniquely aligned neighbors delimit a new window. */
    }
  }
  throw changed();
}
function contiguous(map, first, last) {
  const start = map(first);
  for (let i = first + 1; i <= last; i++) if (map(i) !== start + i - first) throw changed();
  return start;
}
function relocate(base, live, receipt) {
  const { at, needle } = receipt;
  if (base.text.slice(at, at + needle.length) !== needle) throw changed();
  const first = lineAt(base, at),
    last = lineAt(base, at + needle.length - 1);
  const map = alignLines(base, live);
  try {
    const row = contiguous(map, first, last);
    const pos = live.starts[row] + at - base.starts[first];
    if (live.text.slice(pos, pos + needle.length) === needle) return { pos, alignment: 'lines' };
  } catch {
    /* A colleague may have changed other text on the same line. */
  }
  const [oldLeft, newLeft] = anchor(map, first - 1, -1, base.count);
  const [oldRight, newRight] = anchor(map, last + 1, 1, base.count);
  const oldStart = base.starts[oldLeft + 1] ?? base.text.length,
    newStart = live.starts[newLeft + 1] ?? live.text.length;
  const oldEnd = base.starts[oldRight] ?? base.text.length,
    newEnd = live.starts[newRight] ?? live.text.length;
  if (oldEnd - oldStart > 65536 || newEnd - newStart > 65536) throw changed();
  const left = scalars(base.text.slice(oldStart, oldEnd)),
    right = scalars(live.text.slice(newStart, newEnd));
  const from = left.starts.indexOf(at - oldStart),
    to = left.starts.indexOf(at + needle.length - oldStart);
  if (from < 0 || to <= from) throw changed();
  const mapped = contiguous(alignLines(left, right), from, to - 1),
    pos = newStart + right.starts[mapped];
  if (live.text.slice(pos, pos + needle.length) !== needle) throw changed();
  return { pos, alignment: 'characters' };
}
export function replacementText(text) {
  if (
    typeof text !== 'string' ||
    !text.isWellFormed() ||
    text.includes('\0') ||
    Buffer.byteLength(text) > 65536
  )
    throw Error('Supply a UTF-8 replacement of at most 64 KiB.');
  return logical(text);
}
export function matchPlan(current, receipt, replacement, previous) {
  const live = document(current.text);
  const rebased = current.hash !== receipt.hash;
  let location;
  if (rebased) {
    if (!previous || previous.hash !== receipt.hash) return { conflict: true, live };
    try {
      location = relocate(document(previous.text), live, receipt);
    } catch {
      return { conflict: true, live };
    }
  } else location = { pos: receipt.at, alignment: 'revision' };
  const { pos, alignment } = location,
    end = pos + receipt.needle.length;
  if (live.text.slice(pos, end) !== receipt.needle) return { conflict: true, live };
  const raw = new TextLines(current.text),
    first = lineAt(live, pos),
    last = lineAt(live, end);
  const startRaw = raw.starts[first] + pos - live.starts[first],
    endRaw = raw.starts[last] + end - live.starts[last];
  const fallback = raw.ending(first) || raw.ending(first - 1) || raw.ending(0) || '\n';
  let row = first;
  const insert = replacement.replaceAll('\n', () => (row < last ? raw.ending(row++) : fallback));
  const text = raw.bom + raw.text.slice(0, startRaw) + insert + raw.text.slice(endRaw);
  if (Buffer.byteLength(text) > fileLimit) throw Error('The edited file exceeds the supported size.');
  return { text, rebased, alignment, editedRanges: 1 };
}
// Similarity orders the choices returned to the assistant. It never authorizes a write.
export function alternatives(doc, receipt, hash, bind) {
  const { needle, before, after } = receipt,
    top = [];
  let seen = 0,
    pos = 0;
  for (; seen < 4096; seen++) {
    const at = doc.text.indexOf(needle, pos);
    if (at < 0) break;
    let left = 0,
      right = 0;
    while (left < before.length && before[before.length - 1 - left] === doc.text[at - left - 1]) left++;
    while (right < after.length && after[right] === doc.text[at + needle.length + right]) right++;
    top.push({ at, score: left + right, distance: Math.abs(at - receipt.at) });
    top.sort((a, b) => b.score - a.score || a.distance - b.distance || a.at - b.at);
    if (top.length > 4) top.pop();
    pos = at + 1;
  }
  return {
    status: 'source_changed',
    saved: false,
    hash,
    occurrences: seen,
    truncated: seen === 4096 && doc.text.indexOf(needle, pos) >= 0,
    candidates: top.map(({ at }) =>
      bind({ file: receipt.file, hash, at, ...visibleMatch(doc, at, needle.length) }, needle),
    ),
    message:
      'The original occurrence could not be identified with certainty. Check the current candidates before choosing one.',
  };
}
