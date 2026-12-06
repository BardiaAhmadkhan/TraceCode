import { InputError } from './otlp.js';
import { analyzeSpans } from './analysis.js';
import { cohort, profile, representative, routeHistory } from './history.js';
import { increase, median } from './timing.js';
import { schedulingChanges } from './schedule-replay.js';

const minimum = 7,
  maxFindings = 12;

function finding(kind, row, traceId, spanId, evidence, priority, magnitude = 0) {
  return {
    kind,
    service: row.service,
    layer: row.layer,
    operation: row.name ?? row.operation,
    feature: row.featureContext ?? row.feature ?? null,
    anchor: { traceId, spanId },
    evidence,
    priority,
    magnitude,
  };
}

function terminalFindings(sample, target, columns, runs, byId) {
  const groups = new Map();
  for (const id of sample.errorLeaves) {
    const s = byId.get(id);
    // Separate uncertain branches by identity. Missing parents can join later.
    const key = s.lineage === 'rooted' ? s.route : s.spanId;
    const group = groups.get(key) ?? { s, count: 0 };
    group.count++;
    if (!group.s.source && s.source) group.s = s;
    groups.set(key, group);
  }
  const out = [];
  for (const { s, count } of groups.values()) {
    const column = columns.get(s.route) ?? [];
    const recurring = column.filter((p) => p.row.terminalErrors > 0).length;
    let errorAncestors = 0;
    for (let p = byId.get(s.parentId); p; p = byId.get(p.parentId))
      if (p.status === 'error') errorAncestors++;
    out.push(
      finding(
        'terminal_error',
        s,
        target.id,
        s.spanId,
        {
          occurrences: count,
          errorAncestors,
          lineage: s.lineage,
          pathSeenRuns: column.length,
          priorTerminalErrorRuns: recurring,
          referenceRuns: runs.length,
        },
        runs.length >= minimum && recurring > runs.length / 2 ? 3 : 0,
        -recurring,
      ),
    );
  }
  return out;
}

function visibility(observed, references, quantity, spanId) {
  if (!observed) return;
  const peers = references.filter(
    (v) => v?.scopeRoute === observed.scopeRoute && v.scopeRoot === observed.scopeRoot,
  );
  let state = observed.branchMs === 0 ? 'fully-overlapped' : 'observed';
  if (
    peers.length >= minimum &&
    increase(
      observed.scopeMs,
      peers.map((v) => v.scopeMs),
      2,
      0.15,
    ) &&
    increase(
      observed[quantity],
      peers.map((v) => v[quantity]),
      2,
      0.15,
    )
  )
    state = 'exposed-in-slower-window';
  if (!observed.scopeRoot && observed.scopeId === spanId) state = 'local-window';
  return {
    state,
    population: observed.population ?? 'one-operation',
    scope: observed.scopeName,
    scopeSpanId: observed.scopeId,
    scopeRoot: observed.scopeRoot,
    scopeMs: observed.scopeMs,
    branchMs: observed.branchMs,
    exposedMs: observed[quantity],
    quantity,
    samples: peers.length,
    ...(peers.length >= minimum && {
      typicalExposedMs: median(peers.map((v) => v[quantity]).sort((a, b) => a - b)),
      typicalScopeMs: median(peers.map((v) => v.scopeMs).sort((a, b) => a - b)),
    }),
  };
}

function latencyFinding(row, column, id) {
  if (!row.comparable) return null;
  const compatible = column.map((c) => c.row).filter((r) => r.comparable && r.shape === row.shape);
  let stats = increase(
    row.medianMs,
    compatible.map((r) => r.medianMs),
    2,
    0.25,
  );
  let metric = 'median',
    spanId = row.medianId;
  if (!stats && row.count > 1) {
    const sameCount = compatible.filter((r) => r.count === row.count);
    stats = increase(
      row.maxMs,
      sameCount.map((r) => r.maxMs),
      2,
      0.25,
    );
    metric = 'maximum';
    spanId = row.maxId;
  }
  return stats
    ? finding(
        'latency_increase',
        row,
        id,
        spanId,
        {
          ...stats,
          metric,
          calls: row.count,
          visibility: visibility(
            row.visibility,
            compatible.filter((r) => r.count === row.count).map((r) => r.visibility),
            'selfMs',
            spanId,
          ),
        },
        1,
        stats.delta,
      )
    : null;
}

function changes(target, columns, runs, baseline, selectedCounts) {
  if (runs.length < minimum) return [];
  const out = [];
  for (const row of target.routes.values()) {
    const column = columns.get(row.key) ?? [];
    if (!column.length) {
      if (!row.parentKey || columns.has(row.parentKey))
        out.push(
          finding(
            'unseen_path',
            row,
            target.id,
            row.example,
            { calls: row.count, pathSeenRuns: 0, referenceRuns: runs.length },
            4,
            row.count,
          ),
        );
      continue;
    }
    // A median or maximum from several occurrences cannot identify a change in
    // one selected call. Only use that aggregate when the entire group is in scope.
    if (selectedCounts && selectedCounts.get(row.key) !== row.count) continue;
    const latency = latencyFinding(row, column, target.id);
    if (latency) out.push(latency);
    const stats = increase(
      row.count,
      column.map((c) => c.row.count),
      2,
      0.5,
    );
    if (stats)
      out.push(finding('call_count_increase', row, target.id, row.example, stats, 2, stats.delta));
  }
  for (const [key, column] of columns) {
    if (target.routes.has(key) || column.length !== runs.length) continue;
    const row = baseline.routes.get(key);
    if (row.parentKey && !target.routes.has(row.parentKey)) {
      // Suppress a descendant when its own parent already represents a missing consensus path.
      if (columns.get(row.parentKey)?.length === runs.length) continue;
    }
    out.push(
      finding(
        'absent_path',
        row,
        baseline.id,
        row.example,
        { pathSeenRuns: column.length, referenceRuns: runs.length, candidateCalls: 0 },
        5,
        row.count,
      ),
    );
  }
  return out;
}

function selectedBranch(spans, id) {
  if (!id) return null;
  const children = new Map();
  for (const s of spans) {
    if (!children.has(s.parentId)) children.set(s.parentId, []);
    children.get(s.parentId).push(s.spanId);
  }
  if (!spans.some((s) => s.spanId === id))
    throw new InputError('Selected timing operation is absent from this trace.', 404);
  const visit = [id],
    ids = new Set(visit);
  for (let i = 0; i < visit.length; i++)
    for (const next of children.get(visit[i]) ?? [])
      if (!ids.has(next)) {
        ids.add(next);
        visit.push(next);
      }
  return ids;
}

export function investigate(store, id, timingSpanId) {
  const sample = analyzeSpans(id, store.records(id), { scopeRoutes: true });
  const selected = selectedBranch(sample.spans, timingSpanId);
  const byId = new Map(sample.spans.map((s) => [s.spanId, s])),
    times = new Map();
  const target = profile(sample, times),
    { runs, audit } = cohort(store, target),
    columns = routeHistory(runs);
  const baseline = representative(runs, columns);
  const scheduling = schedulingChanges(target, columns, selected);
  const overlap = scheduling.findings.map(({ row, id: spanId, referenceIndex, delta, evidence }) => {
    const current = [...row.layouts.values()].find((l) => l?.id === spanId);
    const peers = columns.get(row.key).map((c) => c.row.layouts?.get(current.signature)?.visibility);
    return finding(
      'overlap_loss',
      row,
      id,
      spanId,
      {
        ...evidence,
        baselineTraceId: runs[referenceIndex].id,
        visibility: visibility(current.visibility, peers, 'branchMs', spanId),
      },
      1,
      delta,
    );
  });
  const relevance = (f) =>
    f.evidence.visibility?.state === 'exposed-in-slower-window'
      ? f.evidence.visibility.scopeRoot
        ? 0
        : 1
      : f.kind === 'overlap_loss'
        ? 1
        : f.evidence.visibility?.state === 'fully-overlapped'
          ? 3
          : 2;
  const selectedCounts = selected ? new Map() : null;
  if (selected)
    for (const s of sample.spans)
      if (selected.has(s.spanId)) selectedCounts.set(s.route, (selectedCounts.get(s.route) ?? 0) + 1);
  const all = [
    ...overlap,
    ...(selected ? [] : terminalFindings(sample, target, columns, runs, byId)),
    ...changes(target, columns, runs, baseline, selectedCounts),
  ].filter(
    (f) =>
      !selected ||
      ((f.kind === 'latency_increase' || f.kind === 'overlap_loss') && selected.has(f.anchor.spanId)),
  );
  all.sort(
    (a, b) =>
      a.priority - b.priority ||
      relevance(a) - relevance(b) ||
      b.magnitude - a.magnitude ||
      a.operation.localeCompare(b.operation) ||
      a.anchor.spanId.localeCompare(b.anchor.spanId),
  );
  const archivedSource = store.sql.prepare(
    "SELECT json_extract(record,'$.source') AS source FROM spans WHERE trace=? AND id=?",
  );
  const findings = all.slice(0, maxFindings).map(({ priority, magnitude, ...item }) => {
    if (item.kind === 'latency_increase') {
      const measured = times.get(item.anchor.spanId);
      item.evidence.quantity = measured.childCount
        ? 'time-outside-recorded-direct-children-ms'
        : 'span-duration-ms';
      item.evidence.anchorObservedMs = measured.uncoveredMs;
    }
    let src;
    if (item.anchor.traceId === id) src = byId.get(item.anchor.spanId).source;
    else {
      const raw = archivedSource.get(item.anchor.traceId, item.anchor.spanId)?.source;
      src = raw ? JSON.parse(raw) : null;
    }
    if (src) {
      const { file, line, symbol, verification } = src;
      item.anchor.source = { file, line, symbol, verification };
    }
    return item;
  });
  const leaders = [],
    exclusions = { crossService: 0, outsideWindow: 0, unrooted: 0 };
  for (const s of sample.spans) {
    if (selected && !selected.has(s.spanId)) continue;
    const time = times.get(s.spanId);
    if (time.crossServiceChildren) exclusions.crossService++;
    if (time.outsideWindowChildren) exclusions.outsideWindow++;
    if (s.lineage !== 'rooted') exclusions.unrooted++;
    if (!time.comparable || s.lineage !== 'rooted' || time.uncoveredMs <= 0) continue;
    leaders.push({ spanId: s.spanId, service: s.service, operation: s.name, ...time });
  }
  leaders.sort((a, b) => b.uncoveredMs - a.uncoveredMs || a.spanId.localeCompare(b.spanId));
  return {
    traceId: id,
    features: sample.features,
    ...(timingSpanId && { timingSpanId }),
    history: {
      state: runs.length >= minimum ? 'supported' : runs.length ? 'limited' : 'unavailable',
      minimumForPatterns: minimum,
      referenceRuns: runs.length,
      traceIds: runs.map((r) => r.id),
      representativeTraceId: baseline?.id ?? null,
      ...audit,
    },
    coverage: {
      spanCount: sample.spans.length,
      atConfiguredSpanLimit: sample.spans.length >= store.maxSpans,
      missingParents: sample.gaps.missingParents.length,
      cycleMembers: sample.gaps.cycleMembers.length,
      terminalErrorSpans: sample.errorLeaves.length,
      ...(scheduling.limited && { scheduleReplayLimited: true }),
    },
    timing: {
      leaders: leaders.slice(0, 5),
      excludedSpans: exclusions,
      replayCoverage: { ...target.clocks, matchedWindows: scheduling.matchedWindows },
    },
    findings,
    omittedFindings: all.length - findings.length,
  };
}
