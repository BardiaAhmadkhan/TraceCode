// Each posting retains a file once per term. Declaration order stays in the verified document.
export class DeclarationIndex {
  constructor() {
    this.names = new Map();
    this.terms = new Map();
  }
  update(doc, adding) {
    const names = new Set(),
      terms = new Set();
    for (const symbol of doc.symbols ?? []) {
      names.add(symbol.name.toLowerCase());
      for (const term of symbol.words) terms.add(term);
    }
    function update(map, keys) {
      for (const key of keys) {
        let files = map.get(key);
        if (adding) {
          if (!files) map.set(key, (files = new Set()));
          files.add(doc);
        } else if (files) {
          files.delete(doc);
          if (!files.size) map.delete(key);
        }
      }
    }
    update(this.names, names);
    update(this.terms, terms);
  }
  candidates(terms, names) {
    const matches = new Set();
    for (const [keys, postings] of [
      [terms, this.terms],
      [names, this.names],
    ]) {
      for (const word of keys) for (const file of postings.get(word) ?? []) matches.add(file);
    }
    return [...matches].sort((a, b) => a.order - b.order);
  }
}
