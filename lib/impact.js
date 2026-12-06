import { InputError } from './otlp.js';
import { LinkedWork } from './linked-work.js';

const cyclic = Symbol('cyclic lineage');
const archives = new WeakMap();

export function impact(store, file, symbol) {
  const normalized = store.sources.relative(file);
  if (!normalized) throw new InputError('Expected a repository source path.');
  // A read snapshot pins external commits. total_changes also observes writes
  // through this connection, including retention changes without a new span.
  const revision = store.sql
    .prepare('SELECT data_version, total_changes() AS local FROM pragma_data_version')
    .get();
  let cache = archives.get(store);
  if (!cache) {
    cache = { entries: new Map(), chars: 0 };
    archives.set(store, cache);
  }
  const key = JSON.stringify([normalized, symbol ?? null]),
    args = symbol ? [normalized, symbol] : [normalized];
  const where = ' WHERE file=?' + (symbol ? ' AND symbol=?' : '');
  const previous = cache.entries.get(key);
  if (previous && previous.external === revision.data_version && previous.local === revision.local) {
    cache.entries.delete(key);
    cache.entries.set(key, previous);
    return JSON.parse(previous.saved);
  }
  // Any append to a matching trace receives a tick above the old maximum. Eviction
  // without such an append reduces the matching trace count. Both values unchanged
  // means unrelated traffic could not have changed this retained result.
  const stamp = store.sql
    .prepare(
      'SELECT count(*) AS n,coalesce(max(t.touched),0) AS newest FROM (SELECT DISTINCT trace FROM spans' +
        where +
        ') m JOIN traces t ON t.id=m.trace',
    )
    .get(...args);
  if (previous && previous.stamp.n === stamp.n && previous.stamp.newest === stamp.newest) {
    previous.external = revision.data_version;
    previous.local = revision.local;
    cache.entries.delete(key);
    cache.entries.set(key, previous);
    return JSON.parse(previous.saved);
  }
  const result = collectImpact(store, normalized, symbol, where, args);
  const saved = JSON.stringify(result);
  if (previous) {
    cache.entries.delete(key);
    cache.chars -= previous.saved.length;
  }
  if (saved.length <= 131072) {
    while (cache.entries.size >= 32 || cache.chars + saved.length > 524288) {
      const first = cache.entries.keys().next().value;
      cache.chars -= cache.entries.get(first).saved.length;
      cache.entries.delete(first);
    }
    cache.entries.set(key, { saved, stamp, external: revision.data_version, local: revision.local });
    cache.chars += saved.length;
  }
  return result;
}

// Review uses the same nearest-feature ancestry as the public impact query. Only
// observations of the captured file revision can provide evidence about old lines.
export function changeImpact(store, file, hash, edits, interactions = []) {
  const where =
    " WHERE file=? AND json_extract(record,'$.source.captureHash')=? AND json_extract(record,'$.source.verification') IN ('runtime-hash','map-content','workspace-at-ingest')";
  return store.readSnapshot(() =>
    collectImpact(store, file, undefined, where, [file, hash], { edits, interactions }),
  );
}
function touchesLine(ranges, line) {
  if (!Number.isInteger(line)) return false;
  let lo = 0,
    hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].last < line) lo = mid + 1;
    else hi = mid;
  }
  return lo < ranges.length && ranges[lo].first <= line;
}
function collectImpact(store, normalized, symbol, where, args, review) {
  const projection =
    "SELECT trace,id,parent,feature,json_extract(record,'$.source.verification') AS evidence" +
    (review ? ",json_extract(record,'$.source.line') AS line" : '') +
    ' FROM spans';
  const hits = store.sql.prepare(projection + where + ' ORDER BY trace').iterate(...args);
  const parent = store.sql.prepare('SELECT id,parent,feature FROM spans WHERE trace=? AND id=?');
  const forest = store.sql.prepare('SELECT id,parent,feature FROM spans WHERE trace=?');
  const features = new Map();
  const clickRoots =
    review &&
    store.sql.prepare(
      "SELECT id,feature FROM spans WHERE trace=? AND parent IS NULL AND layer='ui' AND json_extract(record,'$.name') LIKE 'Click %'",
    );
  const consumers =
    review &&
    store.sql.prepare("SELECT 1 FROM spans WHERE trace=? AND json_extract(record,'$.kind')=5 LIMIT 1");
  let explorer;
  const time = review && store.sql.prepare('SELECT started FROM traces WHERE id=?');
  const checks = new Map(),
    candidates = new Map(),
    active = new Map((review?.interactions ?? []).map((id, i) => [id, i]));
  let unattributedSpans = 0;

  function aggregate(trace, matches) {
    const rank = active.get(trace);
    const clicks =
      rank === undefined ? null : new Map(clickRoots.all(trace).map((s) => [s.id, s.feature]));
    let separate;
    if (clicks?.size && consumers.get(trace)) {
      const spans = store.records(trace);
      explorer ??= new LinkedWork(store);
      separate = explorer.separateConsumers(
        { traceId: trace, spans },
        new Map(spans.map((s) => [s.spanId, s])),
      );
    }
    const started = review ? time.get(trace).started : null;
    const nodes = new Map(matches.map((r) => [r.id, r])),
      resolved = new Map(),
      rootOf = new Map(),
      eligible = new Map(),
      counted = new Set();
    let probes = 0,
      loaded = false;
    function load(id) {
      if (nodes.has(id) || loaded) return nodes.get(id);
      // Isolated hits usually need a single indexed parent. Switch to a thin scan
      // when many unobserved intermediate parents would each require a SQL query.
      if (++probes > 8) {
        for (const r of forest.all(trace)) nodes.set(r.id, r);
        loaded = true;
      } else nodes.set(id, parent.get(trace, id));
      return nodes.get(id);
    }
    for (const hit of matches) {
      if (!resolved.has(hit.id)) {
        let node = hit;
        const chain = [],
          seen = new Set();
        while (node && !resolved.has(node.id) && !seen.has(node.id)) {
          chain.push(node);
          seen.add(node.id);
          node = node.parent ? load(node.parent) : null;
        }
        let feature = node ? (resolved.has(node.id) ? resolved.get(node.id) : cyclic) : null;
        let root = node && rootOf.get(node.id);
        for (const step of chain.reverse()) {
          if (clicks?.size) {
            if (!step.parent) root = step.id;
            if (separate?.has(step.id)) root = null;
            rootOf.set(step.id, root);
          }
          if (feature !== cyclic) feature = step.feature ?? feature;
          resolved.set(step.id, feature);
        }
      }
      const name = resolved.get(hit.id);
      if (!name || name === cyclic) {
        unattributedSpans++;
        continue;
      }
      let entry = features.get(name);
      if (!entry) {
        entry = { feature: name, spans: 0, traces: 0, exampleTraceId: trace, evidence: new Set() };
        features.set(name, entry);
      }
      entry.spans++;
      entry.evidence.add(hit.evidence);
      if (review) {
        const direct = touchesLine(review.edits, hit.line),
          prior = candidates.get(name);
        if (direct) entry.editedLineSpans = (entry.editedLineSpans ?? 0) + 1;
        if (
          !prior ||
          Number(direct) > Number(prior.direct) ||
          (direct === prior.direct && started > prior.started)
        ) {
          entry.exampleTraceId = trace;
          candidates.set(name, { direct, started });
        }
        const root = rootOf.get(hit.id);
        if (clicks?.get(root) === name) {
          if (!eligible.has(name)) eligible.set(name, new Map());
          const roots = eligible.get(name);
          roots.set(root, !!(direct || roots.get(root)));
        }
      }
      if (!counted.has(name)) {
        counted.add(name);
        entry.traces++;
      }
    }
    for (const [name, roots] of eligible) {
      const direct = [...roots.keys()].filter((id) => roots.get(id));
      const best = direct.length ? direct : [...roots.keys()];
      if (best.length !== 1) continue;
      const entry = features.get(name),
        prior = checks.get(name);
      if (
        !prior ||
        (direct.length && !prior.direct) ||
        (!!direct.length === prior.direct && rank < prior.rank)
      ) {
        checks.set(name, { rank, direct: !!direct.length });
        entry.checkTraceId = trace;
        entry.checkRootSpanId = best[0];
      }
    }
  }
  let group = [],
    last;
  for (const hit of hits) {
    if (last !== undefined && hit.trace !== last) {
      aggregate(last, group);
      group = [];
    }
    last = hit.trace;
    group.push(hit);
  }
  if (group.length) aggregate(last, group);
  return {
    file: normalized,
    symbol: symbol ?? null,
    scope: 'observed ancestor features in retained traces',
    unattributedSpans,
    features: [...features.values()]
      .map((entry) => ({ ...entry, evidence: [...entry.evidence].sort() }))
      .sort((a, b) => b.traces - a.traces || a.feature.localeCompare(b.feature)),
  };
}
