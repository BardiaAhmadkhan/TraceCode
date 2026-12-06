import { InputError } from '../otlp.js';
const keys = new Set([
  'tracecode.layer',
  'tracecode.feature',
  'tracecode.source.sha256',
  'tracecode.ui.action',
  'tracecode.workflow.id',
  'tracecode.workflow.step',
  'code.file.path',
  'code.line.number',
  'code.column.number',
  'code.function.name',
  'http.response.status_code',
]);
export function ingestPreviewEvents(run, spans) {
  if (!Array.isArray(spans) || !spans.length || spans.length > 32)
    throw new InputError('Invalid preview event batch.');
  const bounded = spans.map((s) => {
    if (
      !s ||
      ![1, 3].includes(s.kind) ||
      typeof s.name !== 'string' ||
      s.name.length > 240 ||
      !Array.isArray(s.attributes) ||
      s.attributes.length > 16
    )
      throw new InputError('Invalid preview event.');
    const attributes = [];
    for (const item of s.attributes) {
      if (!item || !keys.has(item.key)) continue;
      const value = item.value?.stringValue ?? item.value?.intValue;
      if (typeof value !== 'string' || value.length > 2048)
        throw new InputError('Invalid preview evidence.');
      attributes.push({
        key: item.key,
        value: item.value.stringValue === undefined ? { intValue: value } : { stringValue: value },
      });
    }
    if (
      !attributes.some(
        (a) => a.key === 'tracecode.layer' && ['ui', 'http'].includes(a.value.stringValue),
      )
    )
      throw new InputError('The preview can only report its interface and HTTP events.');
    return {
      traceId: s.traceId,
      spanId: s.spanId,
      parentSpanId: s.parentSpanId,
      name: s.name,
      kind: s.kind,
      startTimeUnixNano: s.startTimeUnixNano,
      endTimeUnixNano: s.endTimeUnixNano,
      attributes,
      ...(s.status && { status: { code: s.status.code } }),
    };
  });
  const resourceSpans = [];
  let previous;
  for (const [i, span] of bounded.entries()) {
    const instance = spans[i].instance;
    if (instance !== undefined && (typeof instance !== 'string' || !/^[0-9a-f]{32}$/.test(instance)))
      throw new InputError('Invalid preview instance.');
    if (!resourceSpans.length || previous !== instance) {
      const attributes = [{ key: 'service.name', value: { stringValue: 'project.browser' } }];
      if (instance) attributes.push({ key: 'service.instance.id', value: { stringValue: instance } });
      resourceSpans.push({ resource: { attributes }, scopeSpans: [{ spans: [] }] });
      previous = instance;
    }
    resourceSpans.at(-1).scopeSpans[0].spans.push(span);
  }
  return run.telemetry({ resourceSpans });
}
