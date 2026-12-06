const compare = (a, b) =>
  a.tier - b.tier || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function matchTier(path, needle, terms) {
  const lower = path.toLowerCase();
  if (!terms.every((term) => lower.includes(term))) return null;
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  if (lower === needle) return 0;
  if (name === needle) return 1;
  if (name.startsWith(needle)) return 2;
  if (name.includes(needle)) return 3;
  return lower.includes(needle) ? 4 : 5;
}
// Keep the best twelve paths even when a match near the end of the capture is exact.
export function findCapturedPaths(paths, query) {
  const needle = query.trim().toLowerCase().replaceAll('\\', '/').slice(0, 240);
  const terms = needle.split(/\s+/);
  const best = [];
  let total = 0;
  for (const path of paths) {
    const tier = matchTier(path, needle, terms);
    if (tier === null) continue;
    total++;
    const item = { path, tier };
    if (best.length === 12 && compare(best[11], item) <= 0) continue;
    const at = best.findIndex((other) => compare(item, other) < 0);
    best.splice(at < 0 ? best.length : at, 0, item);
    if (best.length > 12) best.pop();
  }
  return { files: best.map((item) => item.path), total };
}

const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const pageSize = 100;

// Only the captured manifest is visible here, including when a caller supplies a directory.
export function browseCapturedPaths(
  files,
  { directory = '', query = '', offset = 0, reveal = '', entry = '' } = {},
) {
  const needle = query.trim().toLowerCase().replaceAll('\\', '/').slice(0, 240),
    terms = needle.split(/\s+/);
  const folders = new Map(),
    direct = [],
    prefix = directory ? directory + '/' : '';
  let first, firstSource;
  for (const file of files.keys()) {
    first ??= file;
    if (!firstSource && /\.(?:[cm]?[jt]sx?|sql|py|go|rs|cpp|cs|html|md)$/i.test(file))
      firstSource = file;
    if (needle) {
      const tier = matchTier(file, needle, terms);
      if (tier !== null) direct.push({ path: file, tier });
      continue;
    }
    if (!file.startsWith(prefix)) continue;
    const slash = file.indexOf('/', prefix.length);
    if (slash < 0) direct.push({ path: file });
    else {
      const folder = file.slice(0, slash);
      folders.set(folder, (folders.get(folder) ?? 0) + 1);
    }
  }
  const byName = (a, b) =>
    order.compare(a.path, b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  direct.sort(needle ? compare : byName);
  const rows = [...Array.from(folders, ([path, count]) => ({ path, count })).sort(byName), ...direct];
  const target =
    !needle && reveal
      ? rows.findIndex(
          (r) => r.path === reveal || (r.count !== undefined && reveal.startsWith(r.path + '/')),
        )
      : -1;
  const requested = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const start =
    target >= 0 ? Math.floor(target / pageSize) * pageSize : Math.min(requested, rows.length);
  return {
    entries: rows.slice(start, start + pageSize).map(({ tier, ...row }) => row),
    total: rows.length,
    folders: folders.size,
    offset: start,
    preferred: files.has(entry) ? entry : (firstSource ?? first ?? null),
  };
}
