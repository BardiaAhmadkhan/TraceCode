// Split at unaligned clocks or child windows. An opaque branch still occupies its
// observed parent window; its inner events start a separate timing comparison.
export function elapsedExposure(spans, children, times) {
  const result = new Map();
  const known = spans.filter((s) => s.clockId && s.lineage === 'rooted');
  const attached = new Set();
  for (const s of known)
    if (times.get(s.spanId).comparable)
      for (const child of children.get(s.spanId) ?? []) attached.add(child.spanId);
  for (const root of known) {
    if (attached.has(root.spanId)) continue;
    measureTree(root, children, times, result);
  }
  return result;
}

function measureTree(root, children, times, result) {
  const nodes = [],
    parents = [],
    todo = [[root, 0]];
  while (todo.length) {
    const [s, p] = todo.pop(),
      index = nodes.length;
    nodes.push(s);
    parents.push(p);
    if (times.get(s.spanId).comparable) {
      const kids = children.get(s.spanId) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) todo.push([kids[i], index]);
    }
  }
  const n = nodes.length,
    scope = {
      scopeId: root.spanId,
      scopeRoute: root.route,
      scopeName: root.name,
      scopeMs: times.get(root.spanId).durationMs,
      scopeRoot: !root.parentId,
    };
  if (n === 1) {
    result.set(root.spanId, {
      ...scope,
      branchMs: scope.scopeMs,
      selfMs: times.get(root.spanId).comparable ? scope.scopeMs : 0,
    });
    return;
  }
  const ends = Uint32Array.from(nodes, (_, i) => i),
    up = [Uint32Array.from(parents)];
  for (let i = n - 1; i > 0; i--) ends[parents[i]] = Math.max(ends[parents[i]], ends[i]);
  for (let stride = 2; stride < n; stride *= 2) {
    const previous = up.at(-1);
    up.push(previous.map((p) => previous[p]));
  }
  // The lowest common ancestor of all active tips is the LCA of their preorder extremes.
  function common(first, last) {
    if (ends[first] >= last) return first;
    let i = first;
    for (let k = up.length - 1; k >= 0; k--) if (ends[up[k][i]] < last) i = up[k][i];
    return parents[i];
  }
  let capacity = 1;
  while (capacity < n) capacity *= 2;
  const tips = new Uint32Array(capacity * 2),
    active = new Uint8Array(n),
    childCount = new Int32Array(n);
  function update(i) {
    let at = capacity + i;
    const value = Number(!!active[i] && childCount[i] === 0);
    if (tips[at] === value) return;
    tips[at] = value;
    while ((at = Math.floor(at / 2)) > 0) tips[at] = tips[2 * at] + tips[2 * at + 1];
  }
  function extreme(right) {
    let at = 1;
    while (at < capacity) {
      const first = 2 * at + Number(right);
      at = tips[first] ? first : 2 * at + Number(!right);
    }
    return at - capacity;
  }
  const events = [];
  for (const [i, s] of nodes.entries()) {
    if (s.start === s.end) continue;
    events.push({ t: s.start, i, change: 1 }, { t: s.end, i, change: -1 });
  }
  // OTLP timestamps in a normalized archive are equal-width unsigned decimals.
  events.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  const alone = Array(n).fill(0n),
    branch = Array(n).fill(0n);
  let previous = 0n;
  for (let k = 0; k < events.length;) {
    const stamp = events[k].t,
      now = BigInt(stamp);
    if (tips[1]) {
      const first = extreme(false),
        last = tips[1] === 1 ? first : extreme(true);
      branch[common(first, last)] += now - previous;
      if (first === last && times.get(nodes[first].spanId).comparable) alone[first] += now - previous;
    }
    while (k < events.length && events[k].t === stamp) {
      const { i, change } = events[k++];
      active[i] = Number(change > 0);
      update(i);
      if (i !== 0) {
        childCount[parents[i]] += change;
        update(parents[i]);
      }
    }
    previous = now;
  }
  for (let i = n - 1; i >= 0; i--) {
    result.set(nodes[i].spanId, {
      ...scope,
      branchMs: Number(branch[i]) / 1e6,
      selfMs: Number(alone[i]) / 1e6,
    });
    if (i !== 0) branch[parents[i]] += branch[i];
  }
}
