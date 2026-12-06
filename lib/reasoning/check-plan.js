// A candidate is one execution, even when several recordings use the same label.
export const maxSites = 12;
const sizes = new Uint8Array(1 << maxSites);
for (let mask = 1; mask < sizes.length; mask++) sizes[mask] = 1 + sizes[mask & (mask - 1)];
function profile(action) {
  let all = 0,
    reviewed = 0,
    directReviewed = 0,
    strong = 0;
  for (const p of action.paths) {
    const bit = 1 << p.site;
    all |= bit;
    const direct = p.verification === 'runtime-hash' || p.verification === 'map-content';
    if (direct) strong |= bit;
    if (p.side === 'current' || p.side === 'after') {
      reviewed |= bit;
      if (direct) directReviewed |= bit;
    }
  }
  return { action, all, reviewed, directReviewed, strong };
}
function better(a, b) {
  if (a.covered !== b.covered) return a.covered > b.covered;
  if (a.direct !== b.direct) return a.direct > b.direct;
  if (a.reviewed !== b.reviewed) return a.reviewed > b.reviewed;
  if (a.count !== b.count) return a.count < b.count;
  return a.strong > b.strong;
}
function dominates(p, q) {
  return (
    (p.all & q.all) === q.all &&
    (p.directReviewed & q.directReviewed) === q.directReviewed &&
    (p.reviewed & q.reviewed) === q.reviewed &&
    (p.strong & q.strong) === q.strong
  );
}
function planningPool(profiles, siteCount) {
  const maximum = 48;
  if (profiles.length <= maximum) return { pool: profiles, limited: false };
  // Replacing a dominated candidate with its superset preserves every kind
  // of evidence and never costs another check. Each representative is real.
  const frontier = profiles.filter((p) => !profiles.some((q) => q !== p && dominates(q, p)));
  if (frontier.length <= maximum) return { pool: frontier, limited: false };
  const ranked = [...frontier].sort(
    (a, b) =>
      sizes[b.all] - sizes[a.all] ||
      sizes[b.directReviewed] - sizes[a.directReviewed] ||
      sizes[b.reviewed] - sizes[a.reviewed] ||
      sizes[b.strong] - sizes[a.strong],
  );
  const retained = new Set();
  for (let i = 0; i < siteCount; i++) {
    const bit = 1 << i;
    const best =
      ranked.find((p) => p.directReviewed & bit) ??
      ranked.find((p) => p.reviewed & bit) ??
      ranked.find((p) => p.strong & bit) ??
      ranked.find((p) => p.all & bit);
    if (best) retained.add(best);
  }
  for (const p of ranked) {
    if (retained.size === maximum) break;
    retained.add(p);
  }
  return { pool: frontier.filter((p) => retained.has(p)), limited: true };
}
export function chooseChecks(actions, siteCount, limit = 4) {
  const unique = [],
    seen = new Set();
  for (const a of actions) {
    const p = profile(a),
      signature = [p.all, p.reviewed, p.directReviewed, p.strong].join('/');
    if (p.all && !seen.has(signature)) {
      unique.push(p);
      seen.add(signature);
    }
  }
  const { pool: profiles, limited } = planningPool(unique, siteCount);
  const suffix = new Uint16Array(profiles.length + 1);
  for (let i = profiles.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] | profiles[i].all;
  let best = { covered: 0, direct: 0, reviewed: 0, count: 0, strong: 0 },
    chosen = [],
    winning = 0;
  const path = [];
  // There are at most 48 candidates and four checks. Evaluate joint revision
  // coverage: a locally tied partial plan can have different future usefulness.
  function search(start, all, direct, reviewed, strong) {
    const score = {
      covered: sizes[all],
      direct: sizes[direct],
      reviewed: sizes[reviewed],
      count: path.length,
      strong: sizes[strong],
    };
    if (better(score, best)) {
      best = score;
      chosen = path.slice();
      winning = all;
    }
    if (path.length === limit || sizes[all | suffix[start]] < best.covered) return;
    for (let i = start; i < profiles.length; i++) {
      if (sizes[all | suffix[i]] < best.covered) break;
      const p = profiles[i];
      if (
        (all | p.all) === all &&
        (reviewed | p.reviewed) === reviewed &&
        (direct | p.directReviewed) === direct &&
        (strong | p.strong) === strong
      )
        continue;
      path.push(p);
      search(i + 1, all | p.all, direct | p.directReviewed, reviewed | p.reviewed, strong | p.strong);
      path.pop();
    }
  }
  search(0, 0, 0, 0, 0);
  const indices = (mask) =>
    Array.from({ length: siteCount }, (_, i) => i).filter((i) => mask & (1 << i));
  return {
    checks: chosen.map((p) => ({
      label: p.action.label,
      traceId: p.action.traceId,
      rootSpanId: p.action.rootSpanId,
      sites: indices(p.all),
      reviewedSites: indices(p.reviewed),
      directReviewedSites: indices(p.directReviewed),
      ...(p.action.workflow && { workflow: p.action.workflow }),
    })),
    covered: indices(winning),
    reviewed: best.reviewed,
    directReviewed: best.direct,
    limited,
  };
}
