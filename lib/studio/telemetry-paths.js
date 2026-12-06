// Each node records whether its suffix identifies exactly one captured path.
function suffixIndex(files, foldCase) {
  const root = { children: new Map(), file: '' };
  for (const file of files) {
    let node = root;
    for (const part of file.split('/').reverse()) {
      const key = foldCase ? part.toLowerCase() : part;
      if (!node.children.has(key)) node.children.set(key, { children: new Map(), file });
      else node.children.get(key).file = '';
      node = node.children.get(key);
    }
  }
  return root;
}
function longest(root, parts, foldCase) {
  let node = root,
    depth = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const child = node.children.get(foldCase ? parts[i].toLowerCase() : parts[i]);
    if (!child) break;
    node = child;
    depth++;
  }
  return { file: node.file, depth };
}

// Runtime paths are hints only. Resolution consults the capture and never opens
// a reported host path. Build suffix indexes lazily for identical-content files.
export function runtimeSourcePaths(snapshot) {
  let byDigest;
  return function resolve(input, hash) {
    if (typeof input !== 'string' || input.length > 2048 || /[\0-\x1f]/.test(input)) return '';
    let raw = input;
    if (/^file:/i.test(raw)) {
      try {
        const url = new URL(raw);
        if (url.protocol !== 'file:' || url.hostname || url.search || url.hash) return '';
        raw = decodeURIComponent(url.pathname);
      } catch {
        return '';
      }
    }
    raw = raw.replaceAll('\\', '/');
    const parts = raw.split('/').filter((part) => part && part !== '.');
    if (parts.includes('..') || !parts.length) return '';
    const relative = raw.replace(/^\/work\//, '').replace(/^\.\//, '');
    if (snapshot.files.has(relative)) return relative; // The archive still verifies any supplied digest.
    if (!/^[a-f0-9]{64}$/.test(hash ?? '')) return '';
    if (!byDigest) {
      byDigest = new Map();
      for (const [file, meta] of snapshot.files) {
        const previous = byDigest.get(meta.hash);
        if (!previous) byDigest.set(meta.hash, file);
        else if (typeof previous === 'string') byDigest.set(meta.hash, { files: [previous, file] });
        else previous.files.push(file);
      }
    }
    const bucket = byDigest.get(hash);
    if (!bucket) return '';
    const windows = /^\/?[a-z]:\//i.test(raw) || raw.startsWith('//');
    if (typeof bucket === 'string') {
      const base = bucket.split('/').at(-1),
        name = parts.at(-1);
      return (windows ? base.toLowerCase() === name.toLowerCase() : base === name) ? bucket : '';
    }
    bucket.exact ??= suffixIndex(bucket.files, false);
    const exact = longest(bucket.exact, parts, false);
    if (!windows) return exact.file;
    bucket.folded ??= suffixIndex(bucket.files, true);
    const folded = longest(bucket.folded, parts, true);
    return folded.file || (exact.depth === folded.depth ? exact.file : '');
  };
}
