import { increase, median } from './timing.js';

// Historical geometry is kept only for comparable, bounded sets of immediate child calls.
const maxCalls = 64,
  maxAssignments = 24,
  maxOffset = BigInt(Number.MAX_SAFE_INTEGER) / 8n;
export function childSignature(children) {
  if (children.length < 2 || children.length > maxCalls) return;
  const counts = new Map();
  for (const c of children) counts.set(c.route, (counts.get(c.route) ?? 0) + 1);
  return JSON.stringify([...counts].sort(([a], [b]) => a.localeCompare(b)));
}
export function scheduleLayout(parent, children, time) {
  if (children.length < 2 || children.length > maxCalls || !parent.clockId || !time.comparable) return;
  const origin = BigInt(parent.start);
  if (BigInt(parent.end) - origin > maxOffset) return;
  const calls = children.map((s) => ({
    key: s.route,
    id: s.spanId,
    name: s.name,
    start: Number(BigInt(s.start) - origin),
    length: Number(BigInt(s.end) - BigInt(s.start)),
  }));
  calls.sort(
    (a, b) =>
      a.key.localeCompare(b.key) ||
      a.start - b.start ||
      a.length - b.length ||
      a.id.localeCompare(b.id),
  );
  const groups = [];
  for (const c of calls) {
    if (groups.at(-1)?.key !== c.key) groups.push({ key: c.key, from: 0, count: 0 });
    groups.at(-1).count++;
  }
  let offset = 0;
  for (const g of groups) {
    g.from = offset;
    offset += g.count;
  }
  const signature = JSON.stringify(groups.map((g) => [g.key, g.count]));
  return {
    id: parent.spanId,
    calls,
    groups,
    signature,
    elapsed: time.durationMs,
    gap: time.uncoveredMs,
    overlap: time.overlapMs,
    covered: time.coveredMs,
  };
}

function union(starts, lengths) {
  const sorted = starts.map((start, i) => [start, start + lengths[i]]).sort((a, b) => a[0] - b[0]);
  let end = 0,
    total = 0;
  for (const [lo, hi] of sorted) {
    if (hi > end) {
      total += hi - Math.max(lo, end);
      end = hi;
    }
  }
  return total;
}

function assignmentPlan(a, b) {
  let count = 1;
  const mobile = [];
  for (const { from, count: n } of a.groups) {
    if (n === 1) continue;
    const constant = (calls, axis) =>
      calls.slice(from, from + n).every((c) => c[axis] === calls[from][axis]);
    // A permutation has no effect if neither replay can distinguish its slots.
    if (
      (constant(a.calls, 'length') || constant(b.calls, 'start')) &&
      (constant(b.calls, 'length') || constant(a.calls, 'start'))
    )
      continue;
    mobile.push({ from, n });
    for (let k = 2; k <= n; k++) {
      count *= k;
      if (count > maxAssignments) return { bounded: true, count: 1 };
    }
  }
  return { mobile, count, bounded: false };
}

// Replaying both directions splits changes in the child union symmetrically between
// start spacing and child lengths. Uncovered parent time is measured independently.
export function replay(a, b, plan = assignmentPlan(a, b)) {
  const previousStarts = a.calls.map((c) => c.start),
    currentStarts = b.calls.map((c) => c.start);
  const previousLengths = a.calls.map((c) => c.length),
    currentLengths = b.calls.map((c) => c.length);
  const previousUnion = union(previousStarts, previousLengths),
    currentUnion = union(currentStarts, currentLengths);
  let low = Infinity,
    high = -Infinity;
  function spacing(forward, reverse) {
    return (forward - previousUnion + currentUnion - reverse) / 2e6;
  }
  if (plan.bounded) {
    // Each feasible assignment lies between these interval unions by monotonicity.
    // The total work and longest call tighten the envelope for repeated routes.
    function bounds(slots, lengths) {
      const lo = [],
        hi = [];
      for (const g of a.groups) {
        const values = lengths.slice(g.from, g.from + g.count),
          min = Math.min(...values),
          max = Math.max(...values);
        for (let k = 0; k < g.count; k++) {
          lo.push(min);
          hi.push(max);
        }
      }
      return [
        Math.max(Math.max(...lengths), union(slots, lo)),
        Math.min(
          lengths.reduce((x, y) => x + y, 0),
          union(slots, hi),
        ),
      ];
    }
    const f = bounds(currentStarts, previousLengths),
      r = bounds(previousStarts, currentLengths);
    low = spacing(f[0], r[1]);
    high = spacing(f[1], r[0]);
  } else {
    const permutation = Array.from({ length: previousLengths.length }, (_, i) => i),
      reverse = Array(previousLengths.length);
    function visit(group, at = 0) {
      if (group === plan.mobile.length) {
        for (let i = 0; i < permutation.length; i++) reverse[permutation[i]] = currentLengths[i];
        const effect = spacing(
          union(
            currentStarts,
            permutation.map((i) => previousLengths[i]),
          ),
          union(previousStarts, reverse),
        );
        low = Math.min(low, effect);
        high = Math.max(high, effect);
        return;
      }
      const { from, n } = plan.mobile[group];
      if (at === n) {
        visit(group + 1);
        return;
      }
      for (let j = at; j < n; j++) {
        const i = from + at,
          k = from + j;
        [permutation[i], permutation[k]] = [permutation[k], permutation[i]];
        visit(group, at + 1);
        [permutation[i], permutation[k]] = [permutation[k], permutation[i]];
      }
    }
    visit(0);
  }
  const unionDelta = (currentUnion - previousUnion) / 1e6;
  return {
    spacing: [low, high],
    lengths: [unionDelta - high, unionDelta - low],
    gap: b.gap - a.gap,
    method: plan.bounded ? 'interval-bounds' : 'all-matchings',
  };
}

function witness(a, b) {
  // A pair is illustrative; a triple-overlap interval cannot be billed to every pair.
  let best = null,
    loss = 0;
  const overlap = (x, y) =>
    Math.max(0, Math.min(x.start + x.length, y.start + y.length) - Math.max(x.start, y.start)) / 1e6;
  const singles = b.groups.filter((g) => g.count === 1).map((g) => g.from);
  for (const [i, j] of singles.entries())
    for (const k of singles.slice(i + 1)) {
      const before = overlap(a.calls[j], a.calls[k]),
        after = overlap(b.calls[j], b.calls[k]);
      if (before - after > loss) {
        loss = before - after;
        best = {
          beforeMs: before,
          observedMs: after,
          calls: [j, k].map((n) => ({
            name: b.calls[n].name,
            spanId: b.calls[n].id,
            baselineSpanId: a.calls[n].id,
          })),
        };
      }
    }
  return best;
}

export function schedulingChanges(target, columns, selected) {
  const candidates = [],
    findings = [];
  let remaining = 131072,
    limited = false,
    matchedWindows = 0;
  for (const row of target.routes.values())
    for (const [signature, layout] of row.layouts ?? []) {
      if (!layout || (selected && !selected.has(layout.id))) continue;
      const peers = (columns.get(row.key) ?? [])
        .map(({ row, index }) => ({ layout: row.layouts?.get(signature), index }))
        .filter((p) => p.layout);
      if (peers.length < 7) continue;
      matchedWindows++;
      const elapsed = increase(
        layout.elapsed,
        peers.map((p) => p.layout.elapsed),
        2,
        0.15,
      );
      if (!elapsed) continue;
      const overlaps = peers.map((p) => p.layout.overlap).sort((a, b) => a - b);
      const lower = overlaps[Math.floor(0.1 * overlaps.length)];
      if (lower - layout.overlap < Math.max(2, 0.2 * lower)) continue;
      candidates.push({ row, layout, peers, elapsed });
    }
  candidates.sort(
    (a, b) => b.elapsed.delta - a.elapsed.delta || a.layout.id.localeCompare(b.layout.id),
  );
  for (const { row, layout, peers, elapsed } of candidates) {
    const comparisons = peers.map((p) => ({ ...p, plan: assignmentPlan(p.layout, layout) }));
    const cost = comparisons.reduce(
      (n, p) => n + layout.calls.length * (p.plan.bounded ? 4 : 2 * p.plan.count),
      0,
    );
    if (cost > remaining) {
      limited = true;
      continue;
    }
    remaining -= cost;
    const supported = [];
    for (const peer of comparisons) {
      const delta = layout.elapsed - peer.layout.elapsed;
      if (delta < 2 || peer.layout.overlap - layout.overlap < 2) continue;
      const result = replay(peer.layout, layout, peer.plan);
      if (result.spacing[0] >= Math.max(2, delta / 2)) supported.push({ ...peer, result, delta });
    }
    if (supported.length < Math.ceil(0.8 * peers.length)) continue;
    const middle = median(supported.map((p) => p.result.spacing[0]).sort((a, b) => a - b));
    supported.sort(
      (a, b) =>
        Math.abs(a.result.spacing[0] - middle) - Math.abs(b.result.spacing[0] - middle) ||
        Math.abs(a.delta - elapsed.delta) - Math.abs(b.delta - elapsed.delta) ||
        a.index - b.index,
    );
    const ref = supported[0];
    const quantities = (l) => ({
      elapsedMs: l.elapsed,
      coveredMs: l.covered,
      uncoveredMs: l.gap,
      overlapMs: l.overlap,
    });
    findings.push({
      row,
      id: layout.id,
      referenceIndex: ref.index,
      delta: elapsed.delta,
      evidence: {
        samples: peers.length,
        supportingRuns: supported.length,
        calls: layout.calls.length,
        observed: quantities(layout),
        baseline: quantities(ref.layout),
        medianElapsedMs: elapsed.median,
        baselineSpanId: ref.layout.id,
        spacingEffectMs: ref.result.spacing,
        durationEffectMs: ref.result.lengths,
        uncoveredChangeMs: ref.result.gap,
        matching: ref.result.method,
        pair: witness(ref.layout, layout),
      },
    });
  }
  return { findings, limited, matchedWindows };
}
