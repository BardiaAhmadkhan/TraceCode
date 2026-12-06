import { createHash } from 'node:crypto';

// A turn owns the pages. Published slices are never rewritten, including when a
// later snapshot shares the same page. Workers receive a view, not another copy.
const pageBytes = 256 * 1024;
const pageLimit = 16;
const entryLimit = 8192;
// Independent files cost an open/write/close each. Once the byte budget binds,
// smallest-first admits the most unique contents for that fixed cost. Use the
// capture only to choose the cutoff; actual admission still verifies live bytes.
function admissionSize(files) {
  const upper = 64 * 1024;
  if (!files) return { bytes: upper, slots: entryLimit };
  const unique = new Map();
  let total = 0;
  for (const { hash, size, sqlite } of files.values()) {
    if (!hash || sqlite || size > upper || unique.has(hash)) continue;
    unique.set(hash, size);
    total += size;
  }
  if (total <= pageBytes * pageLimit && unique.size <= entryLimit)
    return { bytes: upper, slots: entryLimit };
  const ordered = [...unique.values()].sort((a, b) => a - b);
  let used = 0,
    count = 0,
    last,
    ties = 0;
  for (const size of ordered) {
    if (used + size > pageBytes * pageLimit || count === entryLimit)
      return { bytes: size, slots: last === size ? ties : 0 };
    ties = last === size ? ties + 1 : 1;
    used += size;
    last = size;
    count++;
  }
  return { bytes: upper, slots: entryLimit };
}
export class SearchPages {
  constructor(files) {
    this.cutoff = admissionSize(files);
    this.atCutoff = 0;
    this.pages = new Map();
    this.spans = new Map();
    this.next = 0;
  }
  add(hash, bytes) {
    if (this.spans.has(hash)) return true;
    if (
      bytes.length > this.cutoff.bytes ||
      this.spans.size >= entryLimit ||
      (bytes.length === this.cutoff.bytes && this.atCutoff >= this.cutoff.slots)
    )
      return false;
    let page = this.tail;
    if (!page || page.used + bytes.length > pageBytes) {
      if (this.pages.size >= pageLimit) return false;
      page = {
        id: ++this.next,
        bytes: new Uint8Array(new SharedArrayBuffer(pageBytes)),
        used: 0,
        live: 0,
      };
      this.pages.set(page.id, page);
      this.tail = page;
    }
    if (bytes.length === this.cutoff.bytes) this.atCutoff++;
    page.bytes.set(bytes, page.used);
    this.spans.set(hash, [page.id, page.used, bytes.length]);
    page.used += bytes.length;
    page.live++;
    return true;
  }
  get(hash) {
    const span = this.spans.get(hash);
    if (!span) return;
    const [id, start, length] = span;
    return this.pages.get(id).bytes.subarray(start, start + length);
  }
  buffers() {
    return Array.from(this.pages, ([id, page]) => [id, page.bytes.buffer]);
  }
  drop(hash) {
    const span = this.spans.get(hash);
    if (!span) return false;
    this.spans.delete(hash);
    const page = this.pages.get(span[0]);
    page.bytes.fill(0, span[1], span[1] + span[2]);
    if (span[2] === this.cutoff.bytes) this.atCutoff--;
    if (--page.live === 0) {
      this.pages.delete(page.id);
      if (this.tail === page) this.tail = null;
    }
    return true;
  }
  clear() {
    for (const page of this.pages.values()) page.bytes.fill(0);
    this.tail = null;
    this.atCutoff = 0;
    this.pages.clear();
    this.spans.clear();
  }
}
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function readSearchBytes(bytes, hash) {
  if (createHash('sha256').update(bytes).digest('hex') !== hash)
    throw Error('The captured search source changed. Start a fresh search.');
  return { hash, size: bytes.byteLength, text: utf8.decode(bytes) };
}
