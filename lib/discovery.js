import { InputError } from './otlp.js';

// Filters for a symptom bind to the same span. A named feature may be reported by
// another span in that trace, as is common for a browser action followed by an RPC.
export function searchSpans(
  store,
  { traceId, feature, service, status, httpStatus, errorType, limit = 40, offset = 0 },
) {
  const conditions = [],
    args = [];
  for (const [column, value] of [
    ['trace', traceId],
    ['service', service],
    ['status', status],
  ]) {
    if (value === undefined) continue;
    conditions.push('s.' + column + '=?');
    args.push(value);
  }
  if (feature !== undefined) {
    conditions.push('s.trace IN (SELECT trace FROM spans WHERE feature=?)');
    args.push(feature);
  }
  let olderSpansMayLackSignals;
  if (httpStatus !== undefined || errorType !== undefined) {
    const scope = ['s.capture=1', ...conditions].join(' AND ');
    olderSpansMayLackSignals = Boolean(
      store.sql
        .prepare('SELECT 1 FROM spans s INDEXED BY spans_legacy WHERE ' + scope + ' LIMIT 1')
        .get(...args),
    );
    if (httpStatus !== undefined) {
      conditions.push('s.http_status=?');
      args.push(httpStatus);
    }
    if (errorType !== undefined) {
      conditions.push('s.error_type=?');
      args.push(errorType);
    }
  }
  if (!conditions.length)
    throw new InputError('Choose a trace ID, feature, service, span status, HTTP code or error type.');
  const rows = store.sql
    .prepare(
      'SELECT s.record FROM spans s WHERE ' +
        conditions.join(' AND ') +
        ' ORDER BY s.start DESC,s.trace,s.id LIMIT ? OFFSET ?',
    )
    .all(...args, limit + 1, offset);
  return {
    spans: rows.slice(0, limit).map(({ record }) => {
      const s = JSON.parse(record);
      return {
        traceId: s.traceId,
        spanId: s.spanId,
        name: s.name,
        service: s.service,
        started: s.start,
        status: s.status,
        ...signals(s),
        source: s.source && { file: s.source.file, line: s.source.line },
      };
    }),
    nextOffset: rows.length > limit ? offset + limit : null,
    ...(olderSpansMayLackSignals !== undefined && { coverage: { olderSpansMayLackSignals } }),
  };
}

export function signals(span) {
  const { httpStatus, errorType, exceptionTypes } = span;
  return {
    ...(httpStatus !== undefined && { httpStatus }),
    ...(errorType && { errorType }),
    ...(exceptionTypes && { exceptionTypes }),
  };
}

export function linkSummary(store, traceId, spanId, row) {
  return {
    outgoing: store.sql
      .prepare('SELECT count(*) AS n FROM span_links WHERE trace=? AND span=?')
      .get(traceId, spanId).n,
    incoming: store.sql
      .prepare('SELECT count(*) AS n FROM span_links WHERE ref_trace=? AND ref_span=?')
      .get(traceId, spanId).n,
    capture: row.capture === 1 ? 'legacy' : 'recorded',
    ...(row.linkLoss && { loss: row.linkLoss }),
  };
}

export function spanLinks(store, { traceId, spanId, direction = 'outgoing', limit = 20, offset = 0 }) {
  const row = store.sql
    .prepare(
      "SELECT capture,json_extract(record,'$.linkLoss') AS loss FROM spans WHERE trace=? AND id=?",
    )
    .get(traceId, spanId);
  if (!row) throw new InputError('Span not found in this archive.', 404);
  if (row.loss) row.linkLoss = JSON.parse(row.loss);
  const [anchor, anchorSpan, target, targetSpan] =
    direction === 'outgoing'
      ? ['trace', 'span', 'ref_trace', 'ref_span']
      : ['ref_trace', 'ref_span', 'trace', 'span'];
  const rows = store.sql
    .prepare(
      `WITH endpoints AS (
         SELECT ${target} AS traceId, ${targetSpan} AS spanId FROM span_links
         WHERE ${anchor}=? AND ${anchorSpan}=? ORDER BY ${target}, ${targetSpan} LIMIT ? OFFSET ?
       )
       SELECT e.traceId, e.spanId, json_extract(s.record,'$.name') AS name, s.service, s.status,
              CASE WHEN s.id IS NOT NULL THEN 'retained' WHEN t.id IS NOT NULL THEN 'span-missing'
                   ELSE 'trace-missing' END AS availability
       FROM endpoints e LEFT JOIN traces t ON t.id=e.traceId
       LEFT JOIN spans s ON s.trace=e.traceId AND s.id=e.spanId
       ORDER BY e.traceId,e.spanId`,
    )
    .all(traceId, spanId, limit + 1, offset);
  return {
    traceId,
    spanId,
    direction,
    summary: linkSummary(store, traceId, spanId, row),
    links: rows.slice(0, limit),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}
