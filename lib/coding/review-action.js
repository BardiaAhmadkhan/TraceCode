import { analyzeSpans } from '../analysis.js';
import { LinkedWork } from '../linked-work.js';
import { actionTree } from './action-tree.js';
import { SourceContinuity } from './source-continuity.js';
import { WorkingSources } from './working-sources.js';

const verified = new Set(['runtime-hash', 'map-content', 'workspace-at-ingest']);
export const click = (s, feature) =>
  !s.parentId && s.layer === 'ui' && s.feature === feature && s.name.startsWith('Click ');
export function sourcePoint(span) {
  const ref = span?.source;
  return ref?.captureHash && ref.line && verified.has(ref.verification)
    ? { file: ref.file, line: ref.line, column: ref.column, hash: ref.captureHash }
    : null;
}
export function controlOrigin(store, root) {
  if (root.source) return sourcePoint(root) ?? { unresolved: true };
  const rows = store.sql
    .prepare(
      "SELECT record FROM spans WHERE trace=? AND parent=? AND layer='ui' AND json_extract(record,'$.name') LIKE 'Annotated ancestor %' LIMIT 2",
    )
    .all(root.traceId, root.spanId);
  if (!rows.length) return null;
  const point = rows.length === 1 && sourcePoint(JSON.parse(rows[0].record));
  return point && root.controlLabel
    ? { ...point, ancestor: true, label: root.controlLabel }
    : { unresolved: true };
}
export function expectedAction(store, feature, capture) {
  const row = store.sql
    .prepare('SELECT record FROM spans WHERE trace=? AND id=?')
    .get(feature.checkTraceId, feature.checkRootSpanId);
  if (!row) throw Error('The original interaction is no longer in the project archive.');
  const point = controlOrigin(store, JSON.parse(row.record));
  if (!point || point.unresolved) return point;
  if (capture.files.get(point.file)?.hash !== point.hash) return { unresolved: true };
  const current = new WorkingSources(capture).refresh({ extra: [point.file] });
  const hit = new SourceContinuity(capture, current).map({
    file: point.file,
    anchor: point.line,
    column: point.column,
  });
  if (!hit || (hit.method && !['line', 'context', 'excerpt', 'moved', 'control'].includes(hit.method)))
    return { unresolved: true };
  return {
    ...(point.ancestor && { ancestor: true, label: point.label }),
    file: hit.seed.file,
    line: hit.seed.anchor,
    column: hit.seed.column,
    hash: current.files.get(hit.seed.file).hash,
  };
}
export function matchesAction(store, candidate, original, target) {
  if (candidate.service !== original.service || candidate.name !== original.name) return false;
  if (!target) return !original.controlLabel || candidate.controlLabel === original.controlLabel;
  const src = target.ancestor ? controlOrigin(store, candidate) : sourcePoint(candidate);
  if (target.ancestor && (!src?.ancestor || src.label !== target.label)) return false;
  return (
    !!src &&
    src.file === target.file &&
    src.hash === target.hash &&
    src.line === target.line &&
    (target.column == null || src.column === target.column)
  );
}
export function actionSample(store, id, spans, root) {
  const tree = actionTree({ traceId: id, spans }, () => new LinkedWork(store)),
    ids = tree.subtree(root);
  return analyzeSpans(
    id,
    spans.filter((s) => ids.has(s.spanId)),
  );
}
