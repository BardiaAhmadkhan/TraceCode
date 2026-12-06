const order = (a, b) => a.start.localeCompare(b.start) || a.spanId.localeCompare(b.spanId);

export function workflowRoots(trace, id) {
  return trace.spans.filter((s) => !s.parentId && s.layer === 'ui' && s.workflowId === id);
}
export function actionTree(trace, explore) {
  const byId = new Map(trace.spans.map((s) => [s.spanId, s])),
    children = new Map();
  for (const s of trace.spans) {
    if (!children.has(s.parentId)) children.set(s.parentId, []);
    children.get(s.parentId).push(s);
  }
  for (const siblings of children.values()) if (siblings.length > 1) siblings.sort(order);
  function ancestors(start) {
    const path = [],
      seen = new Set();
    for (let s = start; s && !seen.has(s.spanId); s = byId.get(s.parentId)) {
      seen.add(s.spanId);
      path.push(s);
    }
    return path;
  }
  const consumers = trace.spans.filter((s) => s.kind === 5);
  const separate = consumers.length
    ? explore
      ? explore().separateConsumers(trace, byId)
      : new Set(consumers.map((s) => s.spanId))
    : null;
  const withheld = new Set();
  function subtree(root) {
    const todo = [root],
      seen = new Set();
    for (let i = 0; i < todo.length; i++) {
      const s = todo[i];
      if (seen.has(s.spanId)) continue;
      if (s !== root && separate?.has(s.spanId)) {
        withheld.add(s.spanId);
        continue;
      }
      seen.add(s.spanId);
      for (const child of children.get(s.spanId) ?? []) todo.push(child);
    }
    return seen;
  }
  return { byId, children, ancestors, subtree, withheld };
}
