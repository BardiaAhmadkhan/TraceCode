import { wordingControl } from './wording-control.js';
// Compare only recent UI recordings in the open run. Several clicks on the same control
// are one candidate; equally plausible controls are evidence of ambiguity.
const generic = new Set(
  'a an and at by button change click clicked clicking do does feature for from how in is it me my of on open or press pressed show the this to when why with work works'.split(
    ' ',
  ),
);
const forms = new Map(
  Object.entries({
    reserving: 'reserve',
    reservation: 'reserve',
    reservations: 'reserve',
    reserved: 'reserve',
    submission: 'submit',
    submitting: 'submit',
    payment: 'pay',
    payments: 'pay',
    cancelling: 'cancel',
    canceled: 'cancel',
    cancelled: 'cancel',
    saving: 'save',
    saved: 'save',
  }),
);
function terms(value) {
  return new Set(
    (
      String(value)
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? []
    )
      .filter((word) => word.length > 1 && !generic.has(word))
      .map((word) => forms.get(word) ?? word)
      .map((word) =>
        word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word,
      ),
  );
}

const controlIdentity = (r) =>
  JSON.stringify([r.feature || r.name, r.file || '', r.line || 0, r.column || 0]);

export function matchRecording(task, candidates, preferFailure = false) {
  const request = terms(task);
  if (!request.size) return null;
  const groups = new Map();
  for (const row of candidates) {
    const key = controlIdentity(row);
    if (!groups.has(key))
      groups.set(key, { terms: terms((row.feature || '') + ' ' + row.name), rows: [] });
    groups.get(key).rows.push(row);
  }
  const counts = new Map();
  for (const group of groups.values())
    for (const word of group.terms) counts.set(word, (counts.get(word) || 0) + 1);
  const qualified = [];
  for (const group of groups.values()) {
    const matches = [...group.terms].filter((word) => request.has(word));
    const unique = matches.some((word) => counts.get(word) === 1);
    // A single generic verb cannot identify someone's intended feature.
    if (
      matches.length < 2 &&
      !(matches.length === 1 && group.terms.size === 1 && unique && matches[0].length >= 6)
    )
      continue;
    const coverage = matches.length / group.terms.size;
    if (coverage < 0.5) continue;
    const weight = matches.reduce((sum, word) => sum + Math.log1p(groups.size / counts.get(word)), 0);
    const row = (preferFailure && group.rows.find((r) => r.failed)) || group.rows[0];
    qualified.push({ row, score: weight * (0.5 + 0.5 * coverage) });
  }
  qualified.sort((a, b) => b.score - a.score);
  if (!qualified.length || (qualified[1] && qualified[1].score >= qualified[0].score * 0.8))
    return null;
  return qualified[0].row;
}

// Trace IDs can contain several independent UI actions. Walk upward from a
// matching location or error using the retained parent links. The compound
// primary key indexes every parent lookup. UNION terminates cycles and shares
// ancestors across observations. A separate message consumer is never proof
// that its producer's click failed.
function ancestryQuery(sql, predicate, withAnnotations = false) {
  const annotated = withAnnotations
    ? "(layer='ui' AND json_extract(record,'$.name') LIKE 'Annotated ancestor %')"
    : '0';
  return sql.prepare(
    'WITH RECURSIVE seeds(id,parent,kind,annotated) AS MATERIALIZED (' +
      "SELECT id,parent,json_extract(record,'$.kind')," +
      annotated +
      ' FROM spans WHERE trace=:trace AND (' +
      predicate +
      ') LIMIT 65), ' +
      'walk(id,parent,kind) AS (SELECT id,parent,kind FROM seeds UNION ' +
      "SELECT s.id,s.parent,json_extract(s.record,'$.kind') FROM walk w JOIN spans s ON s.trace=:trace AND s.id=w.parent " +
      'WHERE COALESCE(w.kind,0)<>5 LIMIT 513) ' +
      'SELECT (SELECT count(*) FROM seeds) AS seeds,count(*) AS visits,json_group_array(id) FILTER (WHERE parent IS NULL) AS roots, ' +
      '(SELECT json_group_array(parent) FROM seeds WHERE annotated AND parent IS NOT NULL) AS annotatedParents FROM walk',
  );
}
function rootsFrom(query, args) {
  const result = query.get(args);
  if (result.seeds > 64 || result.visits > 512) return null;
  return { roots: new Set(JSON.parse(result.roots)), annotated: JSON.parse(result.annotatedParents) };
}
export function recentRecording(project, task, selection, diagnose) {
  const ids = project.run?.interactions;
  if (!ids?.length || (selection && selection.kind !== 'source')) return null;
  if (
    selection?.workingHash &&
    selection.workingHash !== project.snapshot.files.get(selection.file)?.hash
  )
    return null;
  const derived = wordingControl(project.snapshot, selection);
  const points = selection ? [{ line: selection.line, column: selection.column ?? null }] : [];
  if (derived && !points.some((p) => p.line === derived.line && p.column === derived.column))
    points.push(derived);
  const store = project.archive.store;
  return store.readSnapshot(() => {
    const roots = store.sql.prepare(
      "SELECT record FROM spans WHERE trace=? AND parent IS NULL AND layer='ui' ORDER BY start DESC,id DESC LIMIT 9",
    );
    const failures = diagnose && ancestryQuery(store.sql, "status='error' OR http_status>=400");
    const positioned =
      selection &&
      ancestryQuery(
        store.sql,
        "file=:file AND json_extract(record,'$.source.captureHash')=:hash AND json_extract(record,'$.source.verification') IN ('runtime-hash','map-content','workspace-at-ingest') AND json_extract(record,'$.source.line')=:line AND (:column IS NULL OR json_extract(record,'$.source.column')=:column)",
        true,
      );
    const hash = selection && project.snapshot.files.get(selection.file)?.hash,
      rows = [];
    if (selection && (!hash || (selection.captureHash && selection.captureHash !== hash))) return null;
    for (const traceId of new Set(ids.slice(0, 24))) {
      const rootRows = roots.all(traceId);
      if (!rootRows.length) continue;
      const allowed = new Set(),
        annotated = new Set();
      for (const p of points) {
        const reached = rootsFrom(positioned, { trace: traceId, file: selection.file, hash, ...p });
        if (!reached) return null;
        for (const id of reached.roots) allowed.add(id);
        if (p.column !== null) for (const id of reached.annotated) annotated.add(id);
      }
      if (selection && !allowed.size) continue;
      if (rootRows.length > 8) return null;
      const failed = failures ? rootsFrom(failures, { trace: traceId }) : null;
      for (const row of rootRows) {
        const span = JSON.parse(row.record),
          src = span.source;
        if (selection && !allowed.has(span.spanId)) continue;
        const direct =
          annotated.has(span.spanId) ||
          (selection &&
            src?.file === selection.file &&
            src.captureHash === hash &&
            ['runtime-hash', 'map-content', 'workspace-at-ingest'].includes(src.verification) &&
            points.some((p) => p.column !== null && src.line === p.line && src.column === p.column));
        rows.push({
          traceId,
          rootSpanId: span.spanId,
          feature: span.feature,
          name: span.name,
          file: src?.file,
          line: src?.line,
          column: src?.column,
          direct,
          failed: !!failed?.roots.has(span.spanId),
        });
      }
    }
    const direct = rows.filter((row) => row.direct);
    // A precise selected control needs no matching vocabulary in the question.
    if (direct.length && new Set(direct.map(controlIdentity)).size === 1)
      return (diagnose && direct.find((r) => r.failed)) || direct[0];
    return matchRecording(task, direct.length ? direct : rows, diagnose);
  });
}
