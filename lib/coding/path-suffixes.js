// Components, including their boundaries, are reversed. A suffix then occupies
// one contiguous lexical interval regardless of the original directory depth.
const keyOf = (file) => file.split('/').reverse().join('\0') + '\0';
export class PathSuffixes {
  constructor(files) {
    this.entries = Array.from(files, (file) => ({ key: keyOf(file), file }));
    this.entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  lookup(suffix, allowed, limit = 6) {
    const key = keyOf(suffix);
    let lo = 0,
      hi = this.entries.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.entries[mid].key < key) lo = mid + 1;
      else hi = mid;
    }
    const matches = [];
    for (let i = lo; i < this.entries.length && this.entries[i].key.startsWith(key); i++) {
      const file = this.entries[i].file;
      if (!allowed(file)) continue;
      if (matches.length === limit) return { matches, more: true };
      matches.push(file);
    }
    return { matches, more: false };
  }
}
