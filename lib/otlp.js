import { createHash } from 'node:crypto';
export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const traceIdPattern = /^(?!0{32}$)[0-9a-f]{32}$/;
export const spanIdPattern = /^(?!0{16}$)[0-9a-f]{16}$/;
export const typePattern = /^[A-Za-z0-9_][A-Za-z0-9_.$:+-]{0,127}$/;
const layers = new Set([
  'ui',
  'http',
  'server',
  'middleware',
  'database',
  'external',
  'internal',
  'messaging',
]);
const maxUint64 = 18446744073709551615n;

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function list(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new InputError(label + ' must be an array.');
  return value;
}
function attrs(entries) {
  const values = Object.create(null);
  for (const item of list(entries, 'attributes')) {
    if (!object(item) || typeof item.key !== 'string' || !object(item.value))
      throw new InputError('Invalid attribute.');
    values[item.key] = item.value.stringValue ?? item.value.intValue ?? item.value.boolValue;
  }
  return values;
}
function label(value, max = 200) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}
function position(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n < 100000000 ? n : undefined;
}
function id(value, pattern) {
  const normalized = typeof value === 'string' && value.toLowerCase();
  if (!normalized || !pattern.test(normalized)) throw new InputError('Invalid span identity.');
  return normalized;
}
function timestamp(value) {
  if (
    !(typeof value === 'string' && /^\d{1,20}$/.test(value)) &&
    !(Number.isSafeInteger(value) && value >= 0)
  )
    throw new InputError('Invalid nanosecond timestamp.');
  const ns = BigInt(value);
  if (ns > maxUint64) throw new InputError('Timestamp out of range.');
  return ns.toString().padStart(20, '0');
}

function reportedType(value) {
  return typeof value === 'string' && typePattern.test(value) ? value : undefined;
}

function evidence(raw, attributes, traceId, spanId) {
  const rawCount = attributes['messaging.batch.message_count'];
  const count =
    (raw.kind === 4 || raw.kind === 5) && /^(?:0|[1-9][0-9]{0,15})$/.test(String(rawCount))
      ? Number(rawCount)
      : undefined;
  const batchSize = Number.isSafeInteger(count) ? count : undefined;
  if (
    batchSize === undefined &&
    attributes['http.response.status_code'] === undefined &&
    attributes['http.status_code'] === undefined &&
    attributes['error.type'] === undefined &&
    !raw.events?.length &&
    (raw.links == null || (Array.isArray(raw.links) && !raw.links.length)) &&
    !raw.droppedLinksCount
  )
    return;
  const result = {};
  const code = attributes['http.response.status_code'] ?? attributes['http.status_code'];
  if ((typeof code === 'number' || typeof code === 'string') && /^[1-5][0-9]{2}$/.test(String(code)))
    result.httpStatus = Number(code);
  const type = reportedType(attributes['error.type']);
  if (type) result.errorType = type;
  const exceptions = new Set();
  for (const event of Array.isArray(raw.events) ? raw.events : []) {
    if (event?.name !== 'exception' || !Array.isArray(event.attributes)) continue;
    for (const item of event.attributes) {
      if (item?.key !== 'exception.type') continue;
      const value = reportedType(item.value?.stringValue);
      if (value) exceptions.add(value);
    }
  }
  if (exceptions.size) result.exceptionTypes = [...exceptions].sort().slice(0, 4);

  const unique = new Map();
  let invalid = raw.links != null && !Array.isArray(raw.links) ? 1 : 0;
  for (const link of Array.isArray(raw.links) ? raw.links : []) {
    const target = typeof link?.traceId === 'string' && link.traceId.toLowerCase();
    const span = typeof link?.spanId === 'string' && link.spanId.toLowerCase();
    if (
      !target ||
      !span ||
      !traceIdPattern.test(target) ||
      !spanIdPattern.test(span) ||
      (target === traceId && span === spanId)
    ) {
      invalid++;
      continue;
    }
    unique.set(target + span, { traceId: target, spanId: span });
  }
  if (unique.size)
    result.links = [...unique.keys()]
      .sort()
      .slice(0, 128)
      .map((key) => unique.get(key));
  const upstream =
    Number.isInteger(raw.droppedLinksCount) &&
    raw.droppedLinksCount > 0 &&
    raw.droppedLinksCount <= 0xffffffff
      ? raw.droppedLinksCount
      : 0;
  const capped = Math.max(0, unique.size - 128);
  if (batchSize !== undefined) result.batchSize = batchSize;
  if (upstream || invalid || capped) result.linkLoss = { upstream, invalid, capped };
  return Object.keys(result).length ? result : undefined;
}
function clockDomain(resource) {
  const name = resource['service.name'],
    instance = resource['service.instance.id'],
    namespace = resource['service.namespace'] ?? '';
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    typeof instance !== 'string' ||
    !instance.trim() ||
    typeof namespace !== 'string' ||
    [name, instance, namespace].some((v) => v.length > 1024)
  )
    return;
  return createHash('sha256')
    .update(JSON.stringify([namespace, name, instance]))
    .digest('hex');
}

function normalize(raw, resource, clockId) {
  if (!object(raw)) throw new InputError('Invalid span.');
  const traceId = id(raw.traceId, traceIdPattern),
    spanId = id(raw.spanId, spanIdPattern);
  const parentId =
    raw.parentSpanId == null || raw.parentSpanId === '' ? null : id(raw.parentSpanId, spanIdPattern);
  const name = label(raw.name);
  if (!name || spanId === parentId) throw new InputError('Invalid span name or parent.');
  const start = timestamp(raw.startTimeUnixNano),
    end = timestamp(raw.endTimeUnixNano);
  if (end < start) throw new InputError('Span ends before it starts.');
  const a = attrs(raw.attributes);
  const kind = raw.kind ?? 0,
    status = raw.status?.code ?? 0;
  if (!Number.isInteger(kind) || kind < 0 || kind > 5 || ![0, 1, 2].includes(status))
    throw new InputError('Invalid OTLP enum value.');
  const database = label(a['db.system.name'] ?? a['db.system']);
  const layer = layers.has(a['tracecode.layer'])
    ? a['tracecode.layer']
    : database
      ? 'database'
      : ['internal', 'internal', 'server', 'http', 'messaging', 'messaging'][kind];
  const sourceClaim = {
    file: label(a['code.file.path'] ?? a['code.filepath'], 2048),
    line: position(a['code.line.number'] ?? a['code.lineno']),
    column: position(a['code.column.number'] ?? a['code.column']),
    symbol: label(a['code.function.name'] ?? a['code.function']),
    generated: a['tracecode.source.generated'] === true,
    expectedHash:
      typeof a['tracecode.source.sha256'] === 'string' &&
      /^[a-f0-9]{64}$/.test(a['tracecode.source.sha256'])
        ? a['tracecode.source.sha256']
        : undefined,
  };
  return {
    traceId,
    spanId,
    parentId,
    name,
    start,
    end,
    kind,
    status: ['unset', 'ok', 'error'][status],
    layer,
    service: label(resource['service.name']) ?? 'unknown_service',
    version: label(resource['service.version']),
    feature: label(a['tracecode.feature']),
    ...(!parentId &&
      layer === 'ui' &&
      a['tracecode.ui.action'] && { controlLabel: label(a['tracecode.ui.action'], 100) }),
    ...(!parentId &&
      layer === 'ui' &&
      typeof a['tracecode.workflow.id'] === 'string' &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(a['tracecode.workflow.id']) && {
        workflowId: a['tracecode.workflow.id'],
        stepLabel: label(a['tracecode.workflow.step'], 100),
      }),
    database,
    operation: label(a['db.operation.name'] ?? a['db.operation']),
    sourceClaim,
    evidence: clockId
      ? { ...evidence(raw, a, traceId, spanId), clockId }
      : evidence(raw, a, traceId, spanId),
  };
}

export function decodeExport(payload, rawRoots) {
  if (!object(payload)) throw new InputError('Expected an OTLP JSON object.');
  const records = [];
  let rejected = 0;
  for (const group of list(payload.resourceSpans, 'resourceSpans')) {
    if (!object(group)) throw new InputError('Invalid resourceSpans entry.');
    const resource = attrs(group.resource?.attributes),
      clockId = clockDomain(resource);
    for (const scope of list(group.scopeSpans, 'scopeSpans')) {
      if (!object(scope)) throw new InputError('Invalid scopeSpans entry.');
      const spans = list(scope.spans, 'spans');
      if (records.length + rejected + spans.length > 4096)
        throw new InputError('Maximum 4096 spans per request.', 413);
      for (const span of spans) {
        try {
          const record = normalize(span, resource, clockId);
          records.push(record);
          if (rawRoots && !record.parentId && record.layer === 'ui') rawRoots.set(record, span);
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
          rejected++;
        }
      }
    }
  }
  return { records, rejected };
}
