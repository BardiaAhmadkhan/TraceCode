import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { gunzipSync } from 'node:zlib';
import { InputError } from './otlp.js';

export const exportLimit = 2 * 1024 * 1024;
export const jsonType = 'application/json',
  binaryType = 'application/x-protobuf';
export const mediaType = (value) =>
  typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : '';
const { LengthDelimited: delimited, Varint: varint, Bit64: fixed64 } = WireType;

// Project the OpenTelemetry trace.v1 fields used by the archive directly from
// bounded submessages. Logs, arbitrary nested attribute values and exception
// messages never need to be materialized for source attribution.
const string = { wire: delimited, read: (r) => r.string(true) },
  int = { wire: varint, read: (r) => r.int32() },
  uint = { wire: varint, read: (r) => r.uint32() },
  time = { wire: fixed64, read: (r) => String(r.fixed64()) },
  id = {
    wire: delimited,
    read: (r) => {
      const b = r.bytes();
      return b.length <= 16 ? Buffer.from(b).toString('hex') : 'invalid';
    },
  };
function attributeValue(bytes, state, previous) {
  const reader = new BinaryReader(bytes);
  let result = previous ?? {};
  while (reader.pos < reader.len) {
    const [n, w] = next(reader, state);
    if (n === 1 && w === delimited) result = { stringValue: reader.string(true) };
    else if (n === 2 && w === varint) result = { boolValue: reader.bool() };
    else if (n === 3 && w === varint) result = { intValue: String(reader.int64()) };
    else {
      reader.skip(w, n, 32);
      if (n >= 1 && n <= 7) result = {};
    }
  }
  return result;
}
function message(fields) {
  return { wire: delimited, read: (r, state, previous) => parse(r.bytes(), fields, state, previous) };
}
const omitted = Symbol('unretained attribute');
function attributes(keys) {
  const keep = new Set(keys);
  return {
    wire: delimited,
    read: (input, state) => {
      const r = new BinaryReader(input.bytes()),
        fragments = [];
      let key = '';
      // KeyValue fields may arrive in either order. Buffer views let us skip
      // unrelated values without ever decoding private strings or nested maps.
      while (r.pos < r.len) {
        const [field, wire] = next(r, state);
        if ((field === 1 || field === 2) && wire !== delimited)
          throw new InputError('Invalid attribute wire type.');
        if (field === 1) key = r.string(true);
        else if (field === 2) fragments.push(r.bytes());
        else r.skip(wire, field, 32);
      }
      if (!keep.has(key)) return omitted;
      let value;
      for (const fragment of fragments) value = attributeValue(fragment, state, value);
      return { key, value };
    },
  };
}
const resource = message({
  1: [
    'attributes',
    attributes(['service.name', 'service.version', 'service.namespace', 'service.instance.id']),
    true,
  ],
});
const event = message({ 2: ['name', string], 3: ['attributes', attributes(['exception.type']), true] });
const spanAttributes = attributes([
  'http.response.status_code',
  'http.status_code',
  'messaging.batch.message_count',
  'error.type',
  'db.system.name',
  'db.system',
  'db.operation.name',
  'db.operation',
  'code.file.path',
  'code.filepath',
  'code.line.number',
  'code.lineno',
  'code.column.number',
  'code.column',
  'code.function.name',
  'code.function',
  'tracecode.source.generated',
  'tracecode.source.sha256',
  'tracecode.feature',
  'tracecode.layer',
  'tracecode.ui.action',
  'tracecode.workflow.id',
  'tracecode.workflow.step',
  'tracecode.flet.view',
  'tracecode.flet.control',
  'tracecode.flet.binding',
]);
const link = message({ 1: ['traceId', id], 2: ['spanId', id] });
const status = message({ 3: ['code', int] });
const span = message({
  1: ['traceId', id],
  2: ['spanId', id],
  4: ['parentSpanId', id],
  5: ['name', string],
  6: ['kind', int],
  7: ['startTimeUnixNano', time],
  8: ['endTimeUnixNano', time],
  9: ['attributes', spanAttributes, true],
  11: ['events', event, true],
  13: ['links', link, true],
  14: ['droppedLinksCount', uint],
  15: ['status', status],
});
const scope = message({ 2: ['spans', span, true] });
const group = message({ 1: ['resource', resource], 2: ['scopeSpans', scope, true] });
const request = { 1: ['resourceSpans', group, true] };
function next(reader, state) {
  if (++state.fields > 160000) throw new InputError('Trace export exceeds the wire field limit.', 413);
  const tag = reader.tag();
  if (tag[1] === WireType.EndGroup) throw new InputError('Unexpected protobuf end group.');
  return tag;
}
function parse(bytes, fields, state, object = {}) {
  const r = new BinaryReader(bytes);
  while (r.pos < r.len) {
    const [n, w] = next(r, state),
      field = fields[n];
    if (!field) {
      r.skip(w, n, 32);
      continue;
    }
    const [name, type, many] = field;
    if (w !== type.wire) throw new InputError('Invalid wire type for trace field.');
    if (type === span && ++state.spans > 4096)
      throw new InputError('Maximum 4096 spans per request.', 413);
    const value = type.read(r, state, many ? undefined : object[name]);
    if (value === omitted) continue;
    if (many) (object[name] ??= []).push(value);
    else object[name] = value;
  }
  return object;
}
export function decodeTraceBody(bytes, type, encoding = 'identity') {
  if (type !== jsonType && type !== binaryType)
    throw new InputError('Use OTLP/HTTP JSON or binary protobuf.', 415);
  if (!['identity', 'gzip'].includes(encoding))
    throw new InputError('Unsupported content encoding.', 415);
  if (bytes.length > exportLimit) throw new InputError('Request is too large.', 413);
  if (encoding === 'gzip') {
    try {
      bytes = gunzipSync(bytes, { maxOutputLength: exportLimit });
    } catch (e) {
      throw new InputError(
        e.code === 'ERR_BUFFER_TOO_LARGE' ? 'Decoded request is too large.' : 'Invalid gzip body.',
        e.code === 'ERR_BUFFER_TOO_LARGE' ? 413 : 400,
      );
    }
  }
  try {
    if (type === binaryType) return parse(bytes, request, { fields: 0, spans: 0 });
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (e) {
    if (e instanceof InputError) throw e;
    throw new InputError(type === binaryType ? 'Invalid protobuf trace export.' : 'Invalid JSON body.');
  }
}
export function traceReply(type, status, body) {
  if (type !== binaryType) return { status, type: jsonType, bytes: Buffer.from(JSON.stringify(body)) };
  const w = new BinaryWriter();
  if (status !== 200) {
    w.tag(1, varint).int32(body.code).tag(2, delimited).string(body.message);
  } else if (body.partialSuccess) {
    const p = body.partialSuccess;
    w.tag(1, delimited)
      .fork()
      .tag(1, varint)
      .int64(p.rejectedSpans)
      .tag(2, delimited)
      .string(p.errorMessage)
      .join();
  }
  return { status, type: binaryType, bytes: Buffer.from(w.finish()) };
}
export function traceError(type, error) {
  const busy = [5, 6].includes((error.errcode ?? 0) & 255);
  const status = busy ? 503 : error instanceof InputError ? error.status : 500;
  const message = busy
    ? 'Archive is busy. Retry the request.'
    : status === 500
      ? 'Internal TraceCode error.'
      : error.message;
  const code = { 403: 7, 413: 8, 429: 8, 503: 14, 500: 13 }[status] ?? 3;
  return traceReply(type, status, { code, message });
}
