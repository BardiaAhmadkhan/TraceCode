// Iterative two-pass SCC decomposition. Edges point from consumers to prerequisites.
export function dependencyComponents(ids, edges) {
  const out = new Map(ids.map((id) => [id, []])),
    back = new Map(ids.map((id) => [id, []]));
  for (const e of edges)
    if (out.has(e.from) && out.has(e.to)) {
      out.get(e.from).push(e.to);
      back.get(e.to).push(e.from);
    }
  const seen = new Set(),
    order = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const stack = [[id, 0]];
    seen.add(id);
    while (stack.length) {
      const top = stack.at(-1),
        next = out.get(top[0])[top[1]++];
      if (next === undefined) {
        order.push(top[0]);
        stack.pop();
      } else if (!seen.has(next)) {
        seen.add(next);
        stack.push([next, 0]);
      }
    }
  }
  const group = new Map(),
    parts = [];
  for (const id of order.reverse()) {
    if (group.has(id)) continue;
    const i = parts.length,
      members = [],
      stack = [id];
    group.set(id, i);
    while (stack.length) {
      const n = stack.pop();
      members.push(n);
      for (const other of back.get(n))
        if (!group.has(other)) {
          group.set(other, i);
          stack.push(other);
        }
    }
    parts.push(members.sort());
  }
  const forward = parts.map(() => new Set()),
    degrees = parts.map(() => 0),
    rank = parts.map(() => 0);
  for (const e of edges) {
    const a = group.get(e.to),
      b = group.get(e.from);
    if (a === undefined || b === undefined || a === b || forward[a].has(b)) continue;
    forward[a].add(b);
    degrees[b]++;
  }
  const queue = degrees.flatMap((d, i) => (d === 0 ? [i] : []));
  for (let i = 0; i < queue.length; i++)
    for (const b of forward[queue[i]]) {
      rank[b] = Math.max(rank[b], rank[queue[i]] + 1);
      if (!--degrees[b]) queue.push(b);
    }
  return { parts, rank, out, order: queue, dependents: forward };
}
