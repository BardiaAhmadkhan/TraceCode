import { matcher, addLiteralMatches } from '../security/private-fields.js';
import { concealedMatches } from '../security/proposal-privacy.js';
import { maskedText } from '../security/credentials.js';
import { readText } from './files.js';
import { readSearchBytes } from './search-pages.js';
import { TextLines } from './line-edits.js';
import { lineAt } from './source-windows.js';
export { lineAt };

export const pageSize = 40;
const workBytes = 8 * 1024 * 1024;
export const logical = (text) => text.replace(/\r\n|[\r\u2028\u2029]/g, '\n');
export const needleOf = (text) => {
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 400 ||
    !text.isWellFormed() ||
    text.includes('\0')
  )
    throw Error('Supply up to 400 characters of literal source text.');
  return logical(text);
};
export function visibleMatch(doc, start, length) {
  const end = start + length,
    first = lineAt(doc, start),
    last = lineAt(doc, end),
    startOfLine = doc.starts[first],
    endOfLine = doc.end(last);
  const width = Math.max(320, length);
  let lo = Math.max(startOfLine, Math.min(start - 72, endOfLine - width), end - width);
  let hi = Math.min(endOfLine, lo + width);
  // Keep entire Unicode scalar values at the display boundaries.
  if (lo > startOfLine && /[\uDC00-\uDFFF]/.test(doc.text[lo])) lo--;
  if (hi < endOfLine && /[\uD800-\uDBFF]/.test(doc.text[hi - 1])) hi++;
  return {
    line: first + 1,
    column: start - startOfLine + 1,
    endLine: last + 1,
    endColumn: end - doc.starts[last] + 1,
    excerptColumn: lo - startOfLine + 1,
    text: doc.text.slice(lo, hi),
    endsLine: hi === endOfLine,
  };
}

function trigram(text, i) {
  let h =
    Math.imul(text.charCodeAt(i) + 1, 0x9e3779b1) ^
    Math.imul(text.charCodeAt(i + 1) + 1, 0x85ebca6b) ^
    Math.imul(text.charCodeAt(i + 2) + 1, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  return (h ^ (h >>> 15)) >>> 0;
}
function signature(text) {
  let length = 16;
  while (length < 4096 && length * 32 < text.length * 5) length *= 2;
  const bits = new Uint32Array(length),
    mask = length * 32 - 1;
  for (let i = 0; i + 2 < text.length; i++) {
    const h = trigram(text, i),
      a = h & mask,
      b = ((h >>> 16) ^ h) & mask;
    bits[a >>> 5] |= 1 << (a & 31);
    bits[b >>> 5] |= 1 << (b & 31);
  }
  return bits;
}
function allows(bits, grams) {
  const mask = bits.length * 32 - 1;
  for (const h of grams) {
    const a = h & mask,
      b = ((h >>> 16) ^ h) & mask;
    if (!(bits[a >>> 5] & (1 << (a & 31))) || !(bits[b >>> 5] & (1 << (b & 31)))) return false;
  }
  return true;
}

// Both caches contain immutable, content-addressed information. Eviction can only cause a rescan.
class ByteCache {
  constructor(limit, entries) {
    this.limit = limit;
    this.entries = entries;
    this.map = new Map();
    this.bytes = 0;
  }
  get(key) {
    const hit = this.map.get(key);
    if (!hit) return;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }
  add(key, value, cost) {
    if (cost > this.limit) return;
    const old = this.map.get(key);
    if (old) {
      this.map.delete(key);
      this.bytes -= old.cost;
    }
    while (this.map.size && (this.map.size >= this.entries || this.bytes + cost > this.limit)) {
      const [key, drop] = this.map.entries().next().value;
      this.map.delete(key);
      this.bytes -= drop.cost;
    }
    this.map.set(key, { value, cost });
    this.bytes += cost;
  }
}

export class LiteralIndex {
  constructor(load = readText) {
    this.load = load;
    this.views = new Map();
    this.protect([]);
  }
  protect(values) {
    this.privateIndex = values.length ? matcher(values) : null;
    this.signatures = new ByteCache(8 * 1024 * 1024, 8192);
    this.docs = new ByteCache(6 * 1024 * 1024, 12);
  }
  open(id, root, files, blobRoot, buffers) {
    this.views.set(id, { root, files, blobRoot, pages: buffers && new Map(buffers) });
  }
  drop(id) {
    this.views.delete(id);
  }
  scan({ id, needle, pathFilter = '', index = 0, at = 0, collectPrivacy = false }) {
    const view = this.views.get(id);
    if (!view) throw Error('This search view expired. Start the search again.');
    const grams = [];
    for (let i = 0; i + 2 < needle.length; i++) grams.push(trigram(needle, i));
    const necessary = [...new Set(grams)],
      matches = [],
      marked = new Set(),
      stats = { examined: 0, pruned: 0, read: 0, bytesRead: 0 };
    let cost = 0;
    for (; index < view.files.length; index++, at = 0) {
      if (matches.length >= pageSize || cost >= workBytes) break;
      const [file, meta] = view.files[index];
      if (!meta.searchable || (pathFilter && !file.includes(pathFilter))) continue;
      cost += meta.size;
      stats.examined++;
      const bits = this.signatures.get(meta.hash);
      if (bits && !allows(bits, necessary)) {
        stats.pruned++;
        continue;
      }
      let doc = this.docs.get(meta.hash);
      if (!doc) {
        const source = meta.span
          ? readSearchBytes(
              new Uint8Array(view.pages.get(meta.span[0]), meta.span[1], meta.span[2]),
              meta.hash,
            )
          : this.load(meta.stored ? view.blobRoot : view.root, meta.stored ? meta.hash : file, {
              singleLink: true,
            });
        if (source.hash !== meta.hash)
          throw Error('The captured search source changed. Start a fresh search.');
        stats.read++;
        stats.bytesRead += source.size;
        const local = maskedText(source.text),
          hits = [];
        const shown = this.privateIndex
          ? concealedMatches(local, addLiteralMatches(hits, local, this.privateIndex) ? hits : null)
          : local;
        doc = new TextLines(logical(shown));
        doc.marked = local !== source.text;
        this.docs.add(meta.hash, doc, doc.cost);
      }
      if (!bits) {
        const sketch = signature(doc.text);
        this.signatures.add(meta.hash, sketch, sketch.byteLength);
      }
      while (at <= doc.text.length - needle.length) {
        const pos = doc.text.indexOf(needle, at);
        if (pos < 0) break;
        if (collectPrivacy && doc.marked) marked.add(file);
        matches.push({ file, hash: meta.hash, at: pos, ...visibleMatch(doc, pos, needle.length) });
        at = pos + 1;
        if (matches.length === pageSize && at <= doc.text.length - needle.length)
          return { matches, index, at, stats, ...(collectPrivacy && { marked: [...marked] }) };
        if (matches.length === pageSize) break;
      }
    }
    return { matches, index, at: 0, stats, ...(collectPrivacy && { marked: [...marked] }) };
  }
}
