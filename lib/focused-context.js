import { InputError } from './otlp.js';
import { signals } from './discovery.js';

export function agentSpan(s) {
  const item = {
    id: s.spanId,
    parent: s.parentId,
    service: s.service,
    operation: s.name,
    status: s.status,
    layer: s.layer,
    ...signals(s),
  };
  if (s.source) {
    const { file, line, symbol, evidence, verification } = s.source;
    item.source = { file, line, symbol, evidence, verification };
  }
  return item;
}

export function locationKey(s) {
  return JSON.stringify([s.source.file, s.source.line, s.source.captureHash]);
}

export function focusedContext(store, sample, spanId, maxChars) {
  const byId = new Map(sample.spans.map((s) => [s.spanId, s])),
    focus = byId.get(spanId);
  if (!focus) throw new InputError('Span not found in this trace.', 404);
  const seen = new Set([spanId]),
    ancestors = [];
  for (let s = byId.get(focus.parentId); s && !seen.has(s.spanId); s = byId.get(s.parentId)) {
    ancestors.push(s);
    seen.add(s.spanId);
  }
  const children = sample.spans
    .filter((s) => s.parentId === spanId && !seen.has(s.spanId))
    .sort(
      (a, b) =>
        Number(b.status === 'error') - Number(a.status === 'error') ||
        b.durationMs - a.durationMs ||
        a.spanId.localeCompare(b.spanId),
    );
  const result = {
    traceId: sample.traceId,
    features: focus.featureContext ? [focus.featureContext] : [],
    spanCount: sample.spans.length,
    omittedSpans: sample.spans.length,
    missingParents: sample.gaps.missingParents.length,
    cycleMembers: sample.gaps.cycleMembers.length,
    focus: {
      spanId,
      lineage: focus.lineage,
      observedAncestors: ancestors.length,
      directChildren: children.length,
      eligibleSpans: 1 + ancestors.length + children.length,
    },
    spans: [],
  };
  const bytes = (item) => JSON.stringify(item).length;
  const skeleton = (s) => ({ id: s.spanId, parent: s.parentId });
  while (result.features.length && bytes(result) + bytes(skeleton(focus)) + 4 > maxChars)
    result.features.pop();
  let used = bytes(result);
  function append(item) {
    const delta =
      bytes(item) +
      Number(result.spans.length > 0) +
      String(result.omittedSpans - 1).length -
      String(result.omittedSpans).length;
    if (used + delta > maxChars) return false;
    used += delta;
    result.omittedSpans--;
    result.spans.push(item);
    return true;
  }
  function fill(item, fields) {
    const delta = bytes({ ...item, ...fields }) - bytes(item);
    if (used + delta > maxChars) return false;
    Object.assign(item, fields);
    used += delta;
    return true;
  }
  const focusRow = skeleton(focus);
  append(focusRow);
  const detailed = agentSpan(focus);
  if (!fill(focusRow, detailed)) {
    // Identity always fits, even for unusually long or heavily escaped telemetry labels.
    for (const key of [
      'operation',
      'status',
      'httpStatus',
      'errorType',
      'exceptionTypes',
      'layer',
      'service',
      'source',
    ])
      if (detailed[key] !== undefined) fill(focusRow, { [key]: detailed[key] });
  }
  // Reserve ancestor identities before allocating source text or collateral calls.
  const spine = [];
  for (const s of ancestors) {
    const item = skeleton(s);
    if (!append(item)) break;
    spine.push([item, s]);
  }
  const locations = new Set();
  function excerpt(item, s) {
    if (!item.source || maxChars - used < 40 || locations.has(locationKey(s))) return;
    const lines = store.sources.excerpt(s.source);
    if (
      fill(item, { excerpt: lines }) ||
      (lines.lines && fill(item, { excerpt: store.sources.excerpt(s.source, 0) }))
    )
      locations.add(locationKey(s));
  }
  excerpt(focusRow, focus);
  for (const [item, s] of spine) {
    const full = agentSpan(s);
    if (!fill(item, full)) fill(item, { operation: s.name });
  }
  const childRows = [];
  for (const s of children) {
    const full = agentSpan(s);
    if (append(full)) {
      childRows.push([full, s]);
      continue;
    }
    const brief = { ...skeleton(s), operation: s.name };
    if (append(brief)) childRows.push([brief, s]);
  }
  for (const [item, s] of [...spine, ...childRows]) excerpt(item, s);
  return result;
}
