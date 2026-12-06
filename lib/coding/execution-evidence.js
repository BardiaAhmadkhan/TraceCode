import { actionTree } from './action-tree.js';
import { analyzeSpans } from '../analysis.js';
import { childTiming } from '../timing.js';

const accepted = new Set(['runtime-hash', 'map-content', 'workspace-at-ingest']);
const failed = (s) => s.status === 'error' || s.httpStatus >= 400;
const label = (s) =>
  String(s)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 170);
const order = (a, b) => a.start.localeCompare(b.start) || a.spanId.localeCompare(b.spanId);
const summary = (s) =>
  [s.layer, label(s.name), s.httpStatus && 'HTTP ' + s.httpStatus].filter(Boolean).join(' · ');

export function interactionEvidence(trace, selection, snapshot, note, workflowRoot, explore, onScope) {
  const { byId, children, ancestors, subtree, withheld } = actionTree(trace, explore);
  const focus = selection.spanId && byId.get(selection.spanId);
  if (selection.spanId && !focus) throw Error('That operation is absent from this trace.');
  if (focus && workflowRoot && !ancestors(focus).some((s) => s.spanId === workflowRoot.spanId))
    throw Error('That operation belongs to a different recorded action.');
  const uiRoots = (children.get(null) ?? []).filter((s) => s.layer === 'ui');
  const root =
    workflowRoot ??
    (!focus && uiRoots.length === 1
      ? uiRoots[0]
      : !focus && trace.roots?.length === 1
        ? byId.get(trace.roots[0])
        : null);
  const scopeRoot = focus ?? root;
  const branch = scopeRoot ? subtree(scopeRoot) : null;
  let spans = trace.spans;
  if (focus) {
    const keep = new Set((focus.lineage === 'cycle' ? [focus] : ancestors(focus)).map((s) => s.spanId));
    if (focus.lineage !== 'cycle') {
      for (const c of children.get(focus.spanId) ?? []) if (branch.has(c.spanId)) keep.add(c.spanId);
      for (const s of trace.spans)
        if (branch.has(s.spanId) && failed(s)) {
          for (let at = s; at && !keep.has(at.spanId); at = byId.get(at.parentId)) keep.add(at.spanId);
        }
    }
    spans = trace.spans.filter((s) => keep.has(s.spanId));
  } else if (root) {
    spans = trace.spans.filter((s) => branch.has(s.spanId));
    const outside = trace.spans.length - spans.length;
    if (outside)
      note(
        outside +
          ' operations in the same trace are outside the attributed action branch and were excluded.',
      );
  }
  if (withheld.size)
    note(
      'Some nested subscriptions have a separate or shared input context. Their operations were withheld from the selected action.',
    );
  const eligible = new Set(spans.map((s) => s.spanId));
  const ambiguous = !focus && !root && uiRoots.length > 1;
  if (ambiguous)
    note('This trace has independent UI actions. Select an operation to isolate its branch.');
  const title = ambiguous
    ? uiRoots.length + ' UI actions in one trace'
    : label(
        focus?.name ??
          root?.feature ??
          root?.name ??
          trace.features[0] ??
          spans[0]?.name ??
          'Recorded interaction',
      );
  if (onScope && scopeRoot && !ambiguous && scopeRoot.lineage === 'rooted') {
    const ids = new Set(spans.filter((s) => branch.has(s.spanId)).map((s) => s.spanId));
    const complete = new Set(
      [...ids].filter((id) => (children.get(id) ?? []).every((child) => ids.has(child.spanId))),
    );
    onScope(trace.traceId, { root: scopeRoot.spanId, ids, complete });
  }
  function source(s) {
    const ref = s.source;
    return ref?.line &&
      accepted.has(ref.verification) &&
      ref.captureHash &&
      snapshot.files.get(ref.file)?.hash === ref.captureHash
      ? ref
      : null;
  }
  // Each parent is visited at most once across all failure paths. A shared timestamp is never an edge.
  const parentsOfErrors = new Set(),
    errors = spans.filter(failed);
  for (const error of errors) {
    if (error.lineage === 'cycle') continue;
    let p = byId.get(error.parentId);
    while (p && eligible.has(p.spanId) && !parentsOfErrors.has(p.spanId)) {
      parentsOfErrors.add(p.spanId);
      p = byId.get(p.parentId);
    }
  }
  const terminal = errors
    .filter((s) => s.lineage !== 'cycle' && !parentsOfErrors.has(s.spanId))
    .sort(order);
  const terminalIds = new Set(terminal.map((s) => s.spanId)),
    nearFailure = new Set();
  const nearest = new Map(),
    failureSites = [];
  function callerOf(s) {
    let p = byId.get(s.parentId);
    const visited = [];
    while (p && eligible.has(p.spanId) && !source(p) && !nearest.has(p.spanId)) {
      visited.push(p.spanId);
      p = byId.get(p.parentId);
    }
    const hit = p && eligible.has(p.spanId) ? (source(p) ? p : nearest.get(p.spanId)) : null;
    for (const id of visited) nearest.set(id, hit);
    return hit;
  }
  for (const s of terminal) {
    const ref = source(s),
      caller = ref ? null : callerOf(s);
    if (caller) nearFailure.add(caller.spanId);
    if (failureSites.length < 4) {
      const loc = ref ?? (caller && source(caller));
      failureSites.push({
        spanId: s.spanId,
        operation: label(s.name),
        ...(loc && { file: loc.file, line: loc.line, ...(loc.column && { column: loc.column }) }),
        relation: ref ? 'reported source' : caller ? 'nearest verified caller' : 'source unavailable',
      });
    }
  }
  let longest, uncovered;
  for (const s of spans) {
    if (Number.isFinite(s.durationMs) && (!longest || s.durationMs > longest.durationMs)) longest = s;
    if (
      s.lineage !== 'rooted' ||
      !['server', 'middleware', 'database', 'external', 'http', 'messaging'].includes(s.layer)
    )
      continue;
    const timing = childTiming(s, children.get(s.spanId) ?? []);
    if (
      timing.comparable &&
      timing.uncoveredMs > 0 &&
      (!uncovered || timing.uncoveredMs > uncovered.ms)
    ) {
      uncovered = { span: s, ms: timing.uncoveredMs };
    }
  }
  function tier(s) {
    if (s === focus) return 0;
    if (terminalIds.has(s.spanId) || nearFailure.has(s.spanId)) return 1;
    if (s === root || (!s.parentId && s.layer === 'ui')) return 2;
    if (parentsOfErrors.has(s.spanId) || failed(s) || s === uncovered?.span) return 3;
    const parent = byId.get(s.parentId);
    if (parent && (parent.layer !== s.layer || parent.service !== s.service)) return 4;
    return 5;
  }
  // Ties preserve observed order. Pick the strongest leaf for a single real example branch.
  // Other branches are represented by their own evidence, never joined by a causal arrow.
  const ranked = spans.toSorted((a, b) => tier(a) - tier(b) || order(a, b));
  let deepest;
  for (const s of spans)
    if (s.lineage === 'rooted' && (!deepest || s.depth > deepest.depth)) deepest = s;
  const best = focus ?? terminal[0] ?? uncovered?.span ?? deepest ?? spans[0];
  let path =
    best && best.lineage !== 'cycle'
      ? ancestors(best)
          .filter((s) => eligible.has(s.spanId))
          .reverse()
      : [];
  const pathEntry = (s) => {
    const ref = source(s);
    return (
      label(s.name) +
      (ref ? ' · ' + ref.file + ':' + ref.line + (ref.column ? ':' + ref.column : '') : '')
    );
  };
  const pathText =
    path.length > 8
      ? [
          ...path.slice(0, 2).map(pathEntry),
          '… ' + (path.length - 7) + ' intermediate operations …',
          ...path.slice(-5).map(pathEntry),
        ]
      : path.map(pathEntry);
  const seeds = [],
    facts = ['Trace ' + trace.traceId];
  for (const s of ranked) {
    if (facts.length < 17) facts.push(summary(s));
    const ref = source(s);
    if (!ref) {
      note('Some recorded operations have no matching source in this snapshot.');
      continue;
    }
    seeds.push({
      file: ref.file,
      anchor: ref.line,
      column: ref.column,
      layer: s.layer,
      operation: label(s.name),
      focused: s === focus,
      tier: tier(s),
      trace: trace.traceId,
      spanId: s.spanId,
      terminal: terminalIds.has(s.spanId),
      reason: 'Observed ' + s.layer + ' · ' + ref.verification,
    });
  }
  const onPath = new Set(path.map((s) => s.spanId)),
    pathLayers = new Set(path.filter((s) => source(s)).map((s) => s.layer)),
    pathFiles = new Set(path.map((s) => source(s)?.file));
  const also = [];
  for (const s of ranked) {
    const ref = source(s);
    if (!ref || onPath.has(s.spanId) || also.length >= 4) continue;
    if (pathLayers.has(s.layer) && pathFiles.has(ref.file) && !terminalIds.has(s.spanId)) continue;
    const entry = pathEntry(s);
    if (!also.includes(entry)) also.push(entry);
    pathLayers.add(s.layer);
    pathFiles.add(ref.file);
  }
  if (spans.length > 16) note('The operation summary includes 16 prioritized observations.');
  if (spans.some((s) => s.lineage === 'orphan' || s.lineage === 'cycle'))
    note('Some parent links are missing or cyclic. Only retained links support the reported branch.');
  const recording = {
    operations: spans.length,
    errors: errors.length,
    layers: [...new Set(spans.map((s) => s.layer))],
    failures: [...terminal, ...errors.filter((s) => !terminalIds.has(s.spanId))]
      .slice(0, 4)
      .map(summary),
    slowest: longest ? { name: label(longest.name), ms: Number(longest.durationMs.toFixed(3)) } : null,
    branch: pathText,
    also,
    failureSites,
    uncovered: uncovered
      ? {
          name: label(uncovered.span.name),
          ms: Number(uncovered.ms.toFixed(3)),
          spanId: uncovered.span.spanId,
        }
      : null,
  };
  if (explore && scopeRoot && !ambiguous && scopeRoot.lineage !== 'cycle') {
    const publishers = trace.spans.filter((s) => s.kind === 4 && branch.has(s.spanId));
    if (publishers.length) {
      const graph = explore().follow(publishers);
      recording.background = backgroundEvidence(graph, snapshot, trace.traceId, eligible, seeds);
    }
  }
  return { title, seeds, facts, recording };
}

function backgroundEvidence(graph, snapshot, originTrace, directSpans, seeds) {
  const { edges, workers, ...coverage } = graph;
  const byConsumer = new Map();
  for (const edge of edges) {
    const id = edge.consumer.traceId + '/' + edge.consumer.spanId;
    if (!byConsumer.has(id)) byConsumer.set(id, []);
    byConsumer.get(id).push({ producer: edge.producer, relation: edge.relation, hop: edge.hop });
  }
  const branches = workers.map(
    ({ consumer, scope, reasons, operations, recordedLinks, partial, separateConsumers }) => {
      const inputs = byConsumer.get(consumer.traceId + '/' + consumer.spanId);
      const branch = {
        consumer,
        inputs,
        scope,
        reasons,
        recordedLinks,
        ...(partial && { partial }),
        ...(separateConsumers && { separateConsumers }),
      };
      if (scope === 'boundary' || !operations.length) return branch;
      if (consumer.traceId === originTrace && operations.every((s) => directSpans.has(s.spanId)))
        return { ...branch, scope: 'already-in-action' };
      const trace = analyzeSpans(consumer.traceId, operations);
      const measured = interactionEvidence(trace, {}, snapshot, () => {}, trace.spans[0]);
      for (const seed of measured.seeds)
        seeds.push({
          ...seed,
          trace: originTrace,
          linkedTrace: consumer.traceId,
          reason: 'Linked worker · ' + seed.reason,
        });
      return {
        ...branch,
        operations: operations.length,
        errors: measured.recording.errors,
        failureSites: measured.recording.failureSites,
        branch: measured.recording.branch,
      };
    },
  );
  return { ...coverage, workers: branches };
}
