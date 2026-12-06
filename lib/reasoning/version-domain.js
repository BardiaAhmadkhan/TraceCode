import semver from 'semver';

const maximum = Number.MAX_SAFE_INTEGER;
function nextStable(v) {
  if (v.patch < maximum) return [v.major, v.minor, v.patch + 1];
  if (v.minor < maximum) return [v.major, v.minor + 1, 0];
  if (v.major < maximum) return [v.major + 1, 0, 0];
}

// A satisfying version lies at a comparator boundary, immediately after a strict
// lower bound, or at the first stable/prerelease point of that version triple.
// Evaluate each original npm union independently to preserve prerelease admission.
export function versionConflict(rows) {
  const domain = new Set(['0.0.0', '0.0.0-0']);
  for (const { range } of rows) {
    for (const alternatives of range.set)
      for (const comparator of alternatives) {
        const v = comparator.semver;
        if (!v?.version) continue;
        const stable = [v.major, v.minor, v.patch].join('.');
        domain.add(v.version);
        domain.add(stable);
        domain.add(stable + '-0');
        if (v.prerelease.length) {
          const next = v.version + '.0';
          if (semver.valid(next)) domain.add(next);
        } else if (comparator.operator === '>') {
          const next = nextStable(v);
          if (next) domain.add(next.join('.'));
        }
        // The catalogue still checks every declaration if the offline proof budget
        // is exhausted. Resource bounds must never turn uncertainty into a conflict.
        if (domain.size > 4096 || domain.size * rows.length > 350000) return undefined;
      }
  }
  const versions = [...domain].map((v) => new semver.SemVer(v));
  const words = Math.ceil(versions.length / 32);
  const masks = rows.map(({ range }) => {
    const mask = new Uint32Array(words);
    versions.forEach((v, i) => {
      if (range.test(v)) mask[i >>> 5] |= 1 << (i & 31);
    });
    return mask;
  });
  const all = new Uint32Array(words).fill(0xffffffff);
  function intersect(background, indices) {
    const result = background.slice();
    for (const i of indices) for (let w = 0; w < words; w++) result[w] &= masks[i][w];
    return result;
  }
  const indices = rows.map((_, i) => i);
  if (intersect(all, indices).some(Boolean)) return null;
  // QuickXplain: omit a group whenever the background already proves conflict.
  function explain(background, candidates) {
    if (!background.some(Boolean)) return [];
    if (candidates.length === 1) return candidates;
    const middle = Math.floor(candidates.length / 2);
    const left = candidates.slice(0, middle),
      right = candidates.slice(middle);
    const a = explain(intersect(background, right), left);
    const b = explain(intersect(background, a), right);
    return [...a, ...b];
  }
  return explain(all, indices).map((i) => rows[i].clause);
}
