// A renamed control or declaration needs independent authored witnesses in both
// directions. A common helper, a matching name, or filesystem order cannot pick a winner.
const cap = 32;
// A recycled HTML id can point to a different operation. Two explicit binding
// attributes changing independently contradict that id even within the same file.
export function bindingConflict(a, b) {
  if (a?.kind !== 'control' || b?.kind !== 'control') return false;
  const old = new Map(a.hints?.map((h) => JSON.parse(h))),
    changed = new Map();
  for (const h of b.hints ?? []) {
    const [name, value] = JSON.parse(h);
    if (old.has(name) && old.get(name) !== value) changed.set(old.get(name), value);
  }
  return changed.size >= 2 && new Set(changed.values()).size >= 2;
}
function signals(owner, doc) {
  const keys = new Map();
  for (const proof of owner.proofs) {
    if (proof.startsWith('call/')) keys.set(proof, proof);
    else {
      const [property, value] = JSON.parse(proof);
      keys.set(proof, owner.kind === 'rule' ? 'property/' + property : 'value/' + value);
    }
  }
  if (owner.kind === 'control') {
    let parent = owner.parent;
    while (parent && !parent.key) parent = parent.parent;
    if (parent?.key && doc.owners.keys.get(parent.key) === parent) {
      const key = 'parent/' + parent.key;
      keys.set(key, key);
    }
  }
  return keys;
}
function index(documents, others) {
  const postings = new Map(),
    entries = new Map(),
    limited = new Set();
  let visited = 0;
  for (const doc of documents.values())
    for (const owner of doc.owners?.all ?? []) {
      if (++visited > 12000) return null;
      if (!owner.key || !owner.family) continue;
      if (owner.limited) limited.add(owner.family);
      const other = others.get(doc.file)?.owners?.keys;
      const unmatched = !other?.has(owner.key) || bindingConflict(owner, other.get(owner.key));
      const keys = signals(owner, doc);
      if (new Set(keys.values()).size < 2) continue;
      const entry = { owner, doc, keys, unmatched };
      entries.set(owner, entry);
      let family = postings.get(owner.family);
      if (!family) {
        family = new Map();
        postings.set(owner.family, family);
      }
      for (const key of keys.keys()) {
        const list = family.get(key);
        if (!list) family.set(key, [entry]);
        else if (list.length <= cap) list.push(entry);
      }
    }
  return { postings, entries, limited };
}
function compatible(entry, from, to) {
  const prev = from.postings.get(entry.owner.family),
    next = to.postings.get(entry.owner.family);
  if (!next) return [];
  const hits = new Map();
  for (const [key, independent] of entry.keys) {
    const candidates = next.get(key);
    if (!candidates || candidates.length > cap || prev.get(key).length > cap) continue;
    for (const candidate of candidates) {
      if (candidate.owner.key === entry.owner.key) continue;
      if (!hits.has(candidate)) hits.set(candidate, new Set());
      hits.get(candidate).add(independent);
    }
  }
  return [...hits].filter(([, witnesses]) => witnesses.size >= 2).map(([candidate]) => candidate);
}
export function renamedOwners(group, owner) {
  if (group.renamed === undefined) {
    const lost = index(group.before, group.after),
      gained = lost && index(group.after, group.before);
    group.renamed = lost && gained ? { lost, gained } : null;
  }
  if (!group.renamed) return null;
  const { lost, gained } = group.renamed,
    original = lost.entries.get(owner);
  if (!original?.unmatched || lost.limited.has(owner.family) || gained.limited.has(owner.family))
    return null;
  const possible = compatible(original, lost, gained),
    matches = possible.filter((e) => e.unmatched);
  if (!matches.length || matches.length > 4) return null;
  const first = matches[0];
  if (possible.length === 1 && first.doc.owners.keys.get(first.owner.key) === first.owner) {
    const reverse = compatible(first, gained, lost);
    if (reverse.length === 1 && reverse[0] === original)
      return { destination: first.doc.file, renamedKey: first.owner.key };
  }
  return { matches };
}
