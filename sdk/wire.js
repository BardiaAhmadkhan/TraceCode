const maxQueue = 1024;
const kinds = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 };

function randomId(bytes) {
  let value;
  do {
    value = Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  } while (/^0+$/.test(value));
  return value;
}

export function readParent(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/.exec(value);
  if (
    !match ||
    match[1] === 'ff' ||
    (match[1] === '00' && match[5]) ||
    /^0+$/.test(match[2]) ||
    /^0+$/.test(match[3])
  )
    return undefined;
  return { traceId: match[2], spanId: match[3], flags: match[4] };
}

export function header(ctx) {
  return '00-' + ctx.traceId + '-' + ctx.spanId + '-' + ctx.flags;
}

function now() {
  return (
    (BigInt(Math.round(performance.timeOrigin * 1000)) + BigInt(Math.round(performance.now() * 1000))) *
    1000n
  );
}

function attributes(values) {
  return Object.entries(values).flatMap(([key, item]) => {
    if (typeof item === 'string') return [{ key, value: { stringValue: item } }];
    if (typeof item === 'boolean') return [{ key, value: { boolValue: item } }];
    if (Number.isSafeInteger(item)) return [{ key, value: { intValue: String(item) } }];
    return [];
  });
}

export function begin(spec, parent) {
  const context = {
    traceId: parent?.traceId ?? randomId(16),
    spanId: randomId(8),
    flags: parent?.flags ?? '01',
  };
  const started = now();
  const src = spec.source ?? {};
  const links = Array.isArray(spec.links)
    ? spec.links.map((link) => ({
        traceId: typeof link?.traceId === 'string' ? link.traceId : undefined,
        spanId: typeof link?.spanId === 'string' ? link.spanId : undefined,
      }))
    : undefined;
  return {
    context,
    finish(error, thrownType) {
      const ended = now();
      return {
        traceId: context.traceId,
        spanId: context.spanId,
        parentSpanId: parent?.spanId ?? '',
        name: spec.name,
        kind: kinds[spec.kind] ?? 1,
        startTimeUnixNano: String(started),
        endTimeUnixNano: String(ended < started ? started : ended),
        status: { code: error ? 2 : 1 },
        links,
        attributes: attributes({
          ...spec.attributes,
          'error.type': spec.attributes?.['error.type'] ?? thrownType,
          'tracecode.layer': spec.layer,
          'tracecode.feature': spec.feature,
          'code.file.path': src.file,
          'code.line.number': src.line,
          'code.column.number': src.column,
          'code.function.name': src.symbol,
          'tracecode.source.sha256': src.sha256,
          'tracecode.source.generated': src.generated,
        }),
      };
    },
  };
}

export function thrownErrorType(error) {
  try {
    const name = error instanceof Error ? error.name : undefined;
    return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_.$:+-]{0,127}$/.test(name)
      ? name
      : undefined;
  } catch {
    return undefined;
  }
}

let localInstance;
export function createExporter({ service, version, endpoint, onExportError }) {
  if (!service || !endpoint)
    throw new TypeError('Tracing needs a service name and an OTLP/HTTP JSON endpoint.');
  const resource = {
    attributes: attributes({
      'service.name': service,
      'service.version': version,
      'service.instance.id': (localInstance ??= randomId(16)),
    }),
  };
  const queue = [];
  const stats = { sent: 0, dropped: 0 };
  let draining;
  let timer;
  function report(error) {
    try {
      onExportError?.(error);
    } catch {
      /* Instrumentation must preserve the application result. */
    }
  }
  async function transmit(batch) {
    const body = JSON.stringify({
      resourceSpans: [{ resource, scopeSpans: [{ scope: { name: 'tracecode' }, spans: batch }] }],
    });
    for (let attempt = 0; ; attempt++) {
      let retry = true;
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(4000),
        });
        retry = [429, 502, 503, 504].includes(response.status);
        if (!response.ok) throw new Error('Trace export returned HTTP ' + response.status);
        const result = await response.json();
        const rejected = Number(result.partialSuccess?.rejectedSpans ?? 0);
        if (!Number.isSafeInteger(rejected) || rejected < 0 || rejected > batch.length)
          throw new Error('Invalid OTLP acknowledgement');
        stats.sent += batch.length - rejected;
        stats.dropped += rejected;
        if (rejected) report(new Error('Collector rejected ' + rejected + ' spans.'));
        return;
      } catch (error) {
        if (!retry || attempt > 0) {
          stats.dropped += batch.length;
          report(error);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!draining && queue.length) {
      draining = (async () => {
        while (queue.length) await transmit(queue.splice(0, 64));
      })().finally(() => {
        draining = undefined;
        if (queue.length && !timer) timer = setTimeout(flush, 0);
      });
    }
    await draining;
    if (queue.length) return flush();
    return { ...stats };
  }
  return {
    put(span, ctx) {
      if ((parseInt(ctx.flags, 16) & 1) === 0) return;
      if (queue.length >= maxQueue) {
        stats.dropped++;
        report(new Error('Trace export queue is full.'));
        return;
      }
      queue.push(span);
      if (!draining && !timer) timer = setTimeout(flush, 10);
    },
    flush,
  };
}

export function childFetch(run, parent, allowOrigin, input, init, spec = {}) {
  const request = new Request(input, init);
  const method = request.method;
  const attributes = { ...spec.attributes };
  return run(
    { name: spec.name ?? method, kind: 'client', layer: 'http', ...spec, attributes },
    parent,
    async (ctx) => {
      const headers = new Headers(request.headers);
      if (allowOrigin(new URL(request.url).origin)) headers.set('traceparent', header(ctx));
      const response = await fetch(new Request(request, { headers }));
      if (response.status) attributes['http.response.status_code'] = response.status;
      if (response.status >= 400) {
        attributes['error.type'] ??= String(response.status);
        ctx.fail();
      }
      return response;
    },
  );
}
