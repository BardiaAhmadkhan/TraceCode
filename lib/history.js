import { analyzeSpans } from './analysis.js';
import { elapsedExposure } from './elapsed-exposure.js';
import { childSignature, scheduleLayout } from './schedule-replay.js';
import { childTiming, median } from './timing.js';

const maxCohort = 24,
  scanLimit = 96,
  spanBudget = 32768;
const caches = new WeakMap();

const verified = new Set(['runtime-hash', 'map-content', 'workspace-at-ingest']);
function controlAnchor(root) {
  const s = root?.source;
  if (
    root?.layer !== 'ui' ||
    !root.controlLabel ||
    !s?.line ||
    !s.captureHash ||
    !verified.has(s.verification)
  )
    return null;
  return {
    file: s.file,
    hash: s.captureHash,
    line: s.line,
    column: s.column ?? 0,
    label: root.controlLabel,
  };
}

export function profile(sample, measurements = new Map()) {
  const byId = new Map(sample.spans.map((s) => [s.spanId, s])),
    children = new Map();
  for (const s of sample.spans) {
    if (!children.has(s.parentId)) children.set(s.parentId, []);
    children.get(s.parentId).push(s);
  }
  const routes = new Map(),
    terminal = new Set(sample.errorLeaves);
  const hasClocks = sample.spans.some((s) => s.clockId);
  const clocks = {
    multiCallWindows: 0,
    missingInstance: 0,
    mixedClocks: 0,
    outsideWindow: 0,
    uniqueLayouts: 0,
  };
  let end = sample.spans[0].end;
  for (const s of sample.spans) {
    if (s.end > end) end = s.end;
    const direct = children.get(s.spanId) ?? [],
      timing = childTiming(s, direct);
    measurements.set(s.spanId, timing);
    if (s.lineage !== 'rooted') continue;
    let row = routes.get(s.route);
    if (!row) {
      row = {
        key: s.route,
        parentKey: byId.get(s.parentId)?.route ?? null,
        count: 0,
        terminalErrors: 0,
        example: s.spanId,
        service: s.service,
        operation: s.name,
        layer: s.layer,
        feature: s.featureContext,
        times: [],
        comparable: true,
        shape: undefined,
      };
      routes.set(s.route, row);
    }
    row.count++;
    if (direct.length >= 2) {
      clocks.multiCallWindows++;
      if (!s.clockId || direct.some((c) => !c.clockId)) clocks.missingInstance++;
      else if (timing.clockMismatchChildren || timing.crossServiceChildren) clocks.mixedClocks++;
      else if (timing.outsideWindowChildren) clocks.outsideWindow++;
    }
    if (hasClocks && direct.length >= 2) {
      const layout = scheduleLayout(s, direct, timing);
      const signature = layout?.signature ?? childSignature(direct);
      if (signature) {
        row.layouts ??= new Map();
        row.layouts.set(signature, row.layouts.has(signature) ? null : (layout ?? null));
      }
    }
    if (terminal.has(s.spanId)) row.terminalErrors++;
    const shape = JSON.stringify([...new Set(direct.map((c) => c.route))].sort());
    if (row.shape === undefined) row.shape = shape;
    if (!timing.comparable || shape !== row.shape) row.comparable = false;
    row.times.push({ ms: timing.uncoveredMs, id: s.spanId });
  }
  const exposure = elapsedExposure(sample.spans, children, measurements);
  for (const row of routes.values()) {
    for (const layout of row.layouts?.values() ?? [])
      if (layout) {
        layout.visibility = exposure.get(layout.id);
        clocks.uniqueLayouts++;
      }
    if (row.comparable) {
      row.times.sort((a, b) => a.ms - b.ms || a.id.localeCompare(b.id));
      row.medianMs = median(row.times.map((p) => p.ms));
      row.medianId = row.times[Math.floor((row.times.length - 1) / 2)].id;
      row.maxMs = row.times.at(-1).ms;
      row.maxId = row.times.at(-1).id;
      const windows = row.times.map((v) => exposure.get(v.id));
      const first = windows[0];
      // Identical rooted routes cannot be ancestors of one another. Their exclusive
      // credits can be added exactly when they refer to the same enclosing clock window.
      if (first && windows.every((v) => v?.scopeId === first.scopeId))
        row.visibility = {
          ...first,
          population: windows.length === 1 ? 'one-operation' : 'all-route-calls',
          branchMs: windows.reduce((sum, v) => sum + v.branchMs, 0),
          selfMs: windows.reduce((sum, v) => sum + v.selfMs, 0),
        };
    }
    delete row.times;
  }
  const roots = sample.roots.map((id) => byId.get(id).route).sort();
  const control =
    !sample.features.length && roots.length === 1 ? controlAnchor(byId.get(sample.roots[0])) : null;
  return {
    id: sample.traceId,
    spanCount: sample.spans.length,
    start: sample.spans[0].start,
    end,
    features: sample.features,
    control,
    clocks,
    scope: JSON.stringify([sample.features, roots, control]),
    complete:
      roots.length > 0 && !sample.gaps.missingParents.length && !sample.gaps.cycleMembers.length,
    routes,
  };
}

function cacheFor(store) {
  // Each retained trace is immutable except for appended spans. The writer stamps
  // every append with a strictly increasing archive tick, including other processes.
  let cache = caches.get(store);
  if (!cache) {
    cache = {
      entries: new Map(),
      revision: store.sql.prepare("SELECT value FROM metadata WHERE key='timing_revision'"),
      weight: 0,
      read: store.sql.prepare(
        "SELECT id AS spanId,parent AS parentId,start,finish AS end,service,layer,feature,status,json_extract(record,'$.name') AS name,json_extract(record,'$.clockId') AS clockId, CASE WHEN parent IS NULL AND layer='ui' THEN json_extract(record,'$.controlLabel') END AS controlLabel, CASE WHEN parent IS NULL AND layer='ui' THEN json_extract(record,'$.source') END AS controlSource FROM spans WHERE trace=? ORDER BY start,id",
      ),
    };
    caches.set(store, cache);
  }
  const epoch = cache.revision.get()?.value ?? '0';
  if (epoch !== cache.epoch) {
    cache.entries.clear();
    cache.weight = 0;
    cache.epoch = epoch;
  }
  return cache;
}

function historyProfile(cache, row) {
  const old = cache.entries.get(row.id);
  if (old) {
    cache.entries.delete(row.id);
    if (old.revision === row.touched && old.weight === row.count) {
      cache.entries.set(row.id, old);
      return old.value;
    }
    cache.weight -= old.weight;
  }
  const records = cache.read.all(row.id);
  for (const s of records) if (s.controlSource) s.source = JSON.parse(s.controlSource);
  const sample = analyzeSpans(row.id, records, { scopeRoutes: true });
  const value = profile(sample);
  while (
    cache.entries.size &&
    (cache.entries.size >= scanLimit || cache.weight + row.count > spanBudget)
  ) {
    const first = cache.entries.keys().next().value;
    cache.weight -= cache.entries.get(first).weight;
    cache.entries.delete(first);
  }
  if (row.count <= spanBudget) {
    cache.entries.set(row.id, { revision: row.touched, weight: row.count, value });
    cache.weight += row.count;
  }
  return value;
}

export function cohort(store, target) {
  const runs = [],
    excluded = { overlapping: 0, scope: 0, incomplete: 0, atCapacity: 0 };
  const audit = {
    examined: 0,
    examinedSpans: 0,
    excluded,
    stop: 'exhausted',
    basis: target.features.length ? 'named-feature' : target.control ? 'verified-control' : null,
  };
  if (
    !target.complete ||
    (!target.features.length && !target.control) ||
    target.spanCount >= store.maxSpans
  ) {
    audit.stop = !target.complete
      ? 'incomplete-target'
      : target.spanCount >= store.maxSpans
        ? 'span-cap-target'
        : 'unnamed-target';
    return { runs, audit };
  }
  const anchor = target.control;
  const candidates = anchor
    ? store.sql
        .prepare(
          "SELECT t.id,t.touched,t.count FROM spans s JOIN traces t ON t.id=s.trace WHERE s.layer='ui' AND s.parent IS NULL AND s.file=? AND json_extract(s.record,'$.controlLabel')=? AND json_extract(s.record,'$.source.captureHash')=? AND json_extract(s.record,'$.source.line')=? AND s.start<? AND t.started<? ORDER BY s.start DESC,s.trace LIMIT ?",
        )
        .all(
          anchor.file,
          anchor.label,
          anchor.hash,
          anchor.line,
          target.start,
          target.start,
          scanLimit + 1,
        )
    : store.sql
        .prepare(
          [
            'SELECT t.id,t.touched,t.count FROM traces t WHERE t.started<? AND EXISTS',
            '(SELECT 1 FROM spans s WHERE s.feature=? AND s.trace=t.id)',
            'ORDER BY t.started DESC,t.id LIMIT ?',
          ].join(' '),
        )
        .all(target.start, target.features[0], scanLimit + 1);
  const cache = cacheFor(store);
  const seen = new Set();
  for (const [position, row] of candidates.entries()) {
    if (runs.length >= maxCohort) {
      audit.stop = 'cohort-limit';
      break;
    }
    if (position >= scanLimit) {
      audit.stop = 'scan-limit';
      break;
    }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.count >= store.maxSpans) {
      audit.examined++;
      excluded.atCapacity++;
      continue;
    }
    if (audit.examinedSpans + row.count > spanBudget) {
      audit.stop = 'span-limit';
      break;
    }
    audit.examined++;
    audit.examinedSpans += row.count;
    const previous = historyProfile(cache, row);
    if (previous.end > target.start) excluded.overlapping++;
    else if (!previous.complete) excluded.incomplete++;
    else if (previous.scope !== target.scope) excluded.scope++;
    else runs.push(previous);
  }
  return { runs, audit };
}

export function routeHistory(runs) {
  const columns = new Map();
  runs.forEach((run, index) => {
    for (const [key, row] of run.routes) {
      if (!columns.has(key)) columns.set(key, []);
      columns.get(key).push({ index, row });
    }
  });
  return columns;
}

// The L1 medoid is an actual capture minimizing total path-count distance to the
// cohort. Score each sparse column against its implicit zeros using prefix sums.
export function representative(runs, columns) {
  if (!runs.length) return null;
  const scores = new Array(runs.length).fill(0);
  for (const column of columns.values()) {
    const sorted = column.toSorted((a, b) => a.row.count - b.row.count);
    const absent = runs.length - sorted.length;
    let prefix = 0;
    for (let k = 0; k < sorted.length; k++) {
      const { index, row } = sorted[k],
        position = absent + k;
      // All absent rows pay the same column total. Subtract that constant from every score.
      scores[index] += (2 * position - runs.length) * row.count - 2 * prefix;
      prefix += row.count;
    }
  }
  let best = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] < scores[best]) best = i;
  return runs[best];
}
