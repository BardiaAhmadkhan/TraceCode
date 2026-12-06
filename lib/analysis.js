import { createHash } from 'node:crypto';
import { InputError, traceIdPattern } from './otlp.js';
import { agentSpan, focusedContext, locationKey } from './focused-context.js';

function signature(parent, span, scoped) {
  const parts = [parent, span.service, span.layer, span.name];
  if (scoped) parts.push(span.feature ?? null);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function trace(store, id) {
  return analyzeSpans(id, store.records(id));
}

export function analyzeSpans(id, spans, { scopeRoutes = false } = {}) {
  const lookup = new Map(spans.map((s) => [s.spanId, s]));
  const missing = new Set(),
    cycles = new Set();
  const derived = new Map();
  for (const span of spans) {
    if (derived.has(span.spanId)) continue;
    const chain = [];
    const seen = new Set();
    let cursor = span;
    while (cursor && !derived.has(cursor.spanId) && !seen.has(cursor.spanId)) {
      chain.push(cursor);
      seen.add(cursor.spanId);
      cursor = lookup.get(cursor.parentId);
    }
    let ancestor = cursor && derived.get(cursor.spanId);
    if (cursor && !ancestor) {
      const first = chain.findIndex((item) => item.spanId === cursor.spanId);
      for (const member of chain.splice(first)) {
        cycles.add(member.spanId);
        derived.set(member.spanId, {
          lineage: 'cycle',
          depth: 0,
          featureContext: member.feature ?? null,
          route: null,
        });
      }
      ancestor = derived.get(cursor.spanId);
    } else if (!cursor && chain.at(-1)?.parentId) {
      missing.add(chain.at(-1).parentId);
      ancestor = { lineage: 'orphan', depth: -1 };
    }
    for (const member of chain.reverse()) {
      ancestor = {
        lineage: ancestor?.lineage ?? 'rooted',
        depth: (ancestor?.depth ?? -1) + 1,
        featureContext: member.feature ?? ancestor?.featureContext ?? null,
        route: signature(ancestor?.route ?? ancestor?.lineage ?? 'root', member, scopeRoutes),
      };
      derived.set(member.spanId, ancestor);
    }
  }
  for (const span of spans) {
    Object.assign(span, derived.get(span.spanId));
    span.durationMs = Number(BigInt(span.end) - BigInt(span.start)) / 1e6;
  }
  const hasFailingDescendant = new Set();
  for (const s of spans)
    if (s.status === 'error' && s.lineage !== 'cycle') {
      let parent = s.parentId;
      while (parent && lookup.has(parent) && !hasFailingDescendant.has(parent)) {
        hasFailingDescendant.add(parent);
        parent = lookup.get(parent).parentId;
      }
    }
  const errorLeaves = spans
    .filter((s) => s.status === 'error' && s.lineage !== 'cycle' && !hasFailingDescendant.has(s.spanId))
    .map((s) => s.spanId);
  return {
    traceId: id,
    errorLeaves,
    features: [...new Set(spans.map((s) => s.feature).filter(Boolean))].sort(),
    services: [...new Set(spans.map((s) => s.service))].sort(),
    roots: spans.filter((s) => !s.parentId).map((s) => s.spanId),
    gaps: { missingParents: [...missing].sort(), cycleMembers: [...cycles].sort() },
    spans,
  };
}

export { impact } from './impact.js';

export function context(store, id, maxChars = 8000, spanId) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1200 || maxChars > 48000)
    throw new InputError('maxChars must be between 1200 and 48000.');
  const sample = trace(store, id);
  if (spanId) return focusedContext(store, sample, spanId, maxChars);
  const result = {
    traceId: id,
    features: sample.features.slice(0, 3),
    spanCount: sample.spans.length,
    omittedSpans: sample.spans.length,
    missingParents: sample.gaps.missingParents.length,
    cycleMembers: sample.gaps.cycleMembers.length,
    spans: [],
  };
  const locations = new Set();
  while (JSON.stringify(result).length > maxChars && result.features.length) result.features.pop();
  let used = JSON.stringify(result).length;
  const leaves = new Set(sample.errorLeaves);
  const ordered = sample.spans.toSorted(
    (a, b) =>
      Number(leaves.has(b.spanId)) - Number(leaves.has(a.spanId)) ||
      Number(b.status === 'error') - Number(a.status === 'error') ||
      a.depth - b.depth,
  );
  for (const s of ordered) {
    const item = agentSpan(s);
    const overhead =
      Number(result.spans.length > 0) +
      String(result.omittedSpans - 1).length -
      String(result.omittedSpans).length;
    let size = JSON.stringify(item).length + overhead;
    if (used + size > maxChars) continue;
    let key;
    if (s.source && maxChars - used - size >= 35) {
      key = locationKey(s);
      if (!locations.has(key)) {
        const excerpt = store.sources.excerpt(s.source);
        const extra = JSON.stringify({ excerpt }).length - 1;
        if (used + size + extra <= maxChars) {
          item.excerpt = excerpt;
          size += extra;
        }
      }
    }
    used += size;
    result.spans.push(item);
    result.omittedSpans--;
    if (item.excerpt) locations.add(key);
  }
  return result;
}

export function graph(store, traceId) {
  if (traceId && !traceIdPattern.test(traceId)) throw new InputError('Invalid trace ID.');
  if (traceId && !store.sql.prepare('SELECT 1 FROM traces WHERE id=?').get(traceId))
    throw new InputError('Trace not found.', 404);
  const where = traceId ? ' WHERE c.trace=?' : '';
  const args = traceId ? [traceId] : [];
  const nodes = store.sql
    .prepare(
      'SELECT c.service,c.layer,count(*) AS spans FROM spans c' +
        where +
        ' GROUP BY c.service,c.layer ORDER BY c.service,c.layer',
    )
    .all(...args);
  const edges = store.sql
    .prepare(
      'SELECT p.service AS fromService,p.layer AS fromLayer,c.service AS toService,c.layer AS toLayer,count(*) AS calls FROM spans c JOIN spans p ON p.trace=c.trace AND p.id=c.parent' +
        where +
        ' GROUP BY p.service,p.layer,c.service,c.layer ORDER BY p.service,p.layer,c.service,c.layer',
    )
    .all(...args);
  const keys = new Map(nodes.map((n, i) => [JSON.stringify([n.service, n.layer]), 'n' + i]));
  const key = (service, layer) => keys.get(JSON.stringify([service, layer]));
  return {
    nodes: nodes.map((n) => ({ id: key(n.service, n.layer), ...n })),
    edges: edges.map((e) => ({
      from: key(e.fromService, e.fromLayer),
      to: key(e.toService, e.toLayer),
      calls: e.calls,
    })),
  };
}

export function mermaid(map) {
  const encode = (text) =>
    Array.from(text, (c) => (/[a-zA-Z0-9 ._/-]/.test(c) ? c : '#' + c.codePointAt(0) + ';')).join('');
  return [
    'flowchart LR',
    ...map.nodes.map((n) => '  ' + n.id + '["' + encode(n.service + ' / ' + n.layer) + '"]'),
    ...map.edges.map((e) => '  ' + e.from + ' -->|' + e.calls + '| ' + e.to),
  ].join('\n');
}

function paths(sample) {
  const result = new Map(),
    byId = new Map(sample.spans.map((s) => [s.spanId, s]));
  for (const span of sample.spans) {
    if (span.lineage !== 'rooted') continue;
    let entry = result.get(span.route);
    if (!entry) {
      const tail = [];
      for (let node = span; node && tail.length < 5; node = byId.get(node.parentId))
        tail.unshift(node.name);
      entry = {
        signature: span.route,
        path: tail,
        depth: span.depth,
        service: span.service,
        layer: span.layer,
        count: 0,
        errors: 0,
      };
      result.set(span.route, entry);
    }
    entry.count++;
    entry.errors += Number(span.status === 'error');
  }
  return result;
}

export function compare(store, before, after) {
  return compareSamples(trace(store, before), trace(store, after));
}
export function compareSamples(a, b) {
  const before = a.traceId,
    after = b.traceId;
  const left = paths(a),
    right = paths(b);
  const added = [],
    removed = [],
    changed = [];
  for (const [key, item] of right) {
    const old = left.get(key);
    if (!old) added.push(item);
    else if (old.count !== item.count || old.errors !== item.errors)
      changed.push({ ...item, beforeCount: old.count, beforeErrors: old.errors });
  }
  for (const [key, item] of left) if (!right.has(key)) removed.push(item);
  const warnings = [];
  if (!a.features.length || !b.features.length)
    warnings.push('Feature identity is missing from at least one trace.');
  else if (JSON.stringify(a.features) !== JSON.stringify(b.features))
    warnings.push('The observed feature sets differ.');
  if ([a, b].some((t) => t.gaps.missingParents.length || t.gaps.cycleMembers.length))
    warnings.push('Parent evidence is incomplete. Only rooted paths were compared.');
  const versions = (sample) =>
    [
      ...new Set(
        sample.spans.filter((s) => s.version).map((s) => JSON.stringify([s.service, s.version])),
      ),
    ]
      .sort()
      .map((pair) => {
        const [service, version] = JSON.parse(pair);
        return { service, version };
      });
  return {
    before,
    after,
    features: { before: a.features, after: b.features },
    versions: { before: versions(a), after: versions(b) },
    warnings,
    added,
    removed,
    changed,
    different: Boolean(added.length || removed.length || changed.length),
  };
}
