// A parent and its children can overlap or cross clock domains. These are wall-clock
// observations. They do not establish local CPU consumption or a blocking critical path.
const milliseconds = (ns) => Number(ns) / 1e6;

export function childTiming(span, children) {
  const start = BigInt(span.start),
    end = BigInt(span.end);
  let covered = 0n,
    total = 0n,
    right = start,
    outside = 0,
    remote = 0,
    mismatched = 0;
  // Both archive projections are ordered by start. Clipping preserves that order.
  for (const child of children) {
    const a = BigInt(child.start),
      b = BigInt(child.end);
    if (child.service !== span.service) remote++;
    if ((child.clockId ?? null) !== (span.clockId ?? null)) mismatched++;
    if (a < start || b > end) outside++;
    const lo = a < start ? start : a,
      hi = b > end ? end : b;
    if (hi <= lo) continue;
    total += hi - lo;
    if (hi > right) {
      covered += hi - (lo > right ? lo : right);
      right = hi;
    }
  }
  return {
    durationMs: milliseconds(end - start),
    childCount: children.length,
    coveredMs: milliseconds(covered),
    uncoveredMs: milliseconds(end - start - covered),
    overlapMs: milliseconds(total - covered),
    outsideWindowChildren: outside,
    crossServiceChildren: remote,
    ...(mismatched && { clockMismatchChildren: mismatched }),
    comparable: outside === 0 && remote === 0 && mismatched === 0,
  };
}

export function median(sorted) {
  const i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
}

// A one-sided descriptive signal, with an empirical upper-tail and practical effect gate.
// Each reference run supplies one value regardless of the number of calls it recorded.
export function increase(observed, values, absoluteFloor, relativeFloor) {
  if (values.length < 7) return null;
  const sorted = values.toSorted((a, b) => a - b),
    typical = median(sorted);
  const mad = median(sorted.map((v) => Math.abs(v - typical)).sort((a, b) => a - b));
  const p90 = sorted[Math.ceil(0.9 * sorted.length) - 1],
    delta = observed - typical;
  // A common slow mode can sit far above the median with MAD near zero. A
  // material increase must also clear the observed upper regime by the effect floor.
  const tailDelta = observed - p90;
  if (tailDelta < Math.max(absoluteFloor, relativeFloor * p90) || delta <= (3.5 * mad) / 0.67448975)
    return null;
  return {
    observed,
    median: typical,
    mad,
    p90,
    delta,
    samples: sorted.length,
    priorAtOrAbove: sorted.filter((v) => v >= observed).length,
  };
}
