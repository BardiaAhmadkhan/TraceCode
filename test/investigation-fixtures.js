import { field, pack, sid, span, tid } from './fixtures.js';

export function capture(store, run, nodes, { feature = 'checkout.quote', base, version = '1' } = {}) {
  const epoch = base ?? 1700000000000000000n + BigInt(run) * 10000000000n,
    groups = new Map();
  for (const n of nodes) {
    const service = n.service ?? 'checkout-api';
    if (!groups.has(service)) groups.set(service, []);
    const attributes = [field('tracecode.layer', n.layer ?? 'internal')];
    const scoped = n.feature === undefined ? (!n.parent ? feature : null) : n.feature;
    if (scoped) attributes.push(field('tracecode.feature', scoped));
    if (n.file) {
      attributes.push(field('code.file.path', n.file), field('code.line.number', n.line ?? 1));
    }
    groups.get(service).push(
      span(n.id, {
        traceId: tid(run),
        name: n.name,
        parentSpanId: n.parent ? sid(n.parent) : '',
        startTimeUnixNano: String(epoch + BigInt(Math.round(n.start * 1e6))),
        endTimeUnixNano: String(epoch + BigInt(Math.round(n.end * 1e6))),
        status: { code: n.error ? 2 : 1 },
        attributes,
      }),
    );
  }
  const payload = {
    resourceSpans: [...groups].map(([service, spans]) => {
      const group = pack(spans, service).resourceSpans[0];
      group.resource.attributes = [field('service.name', service), field('service.version', version)];
      return group;
    }),
  };
  return store.ingest(payload);
}
export function checkout(durations, { fail = false, rootName = 'Quote', file } = {}) {
  let cursor = 5;
  const calls = durations.map((duration, i) => {
    const start = cursor;
    cursor += duration;
    return {
      id: i + 2,
      parent: 1,
      name: 'Read tariff',
      start,
      end: cursor,
      layer: 'database',
      file,
      error: fail,
    };
  });
  return [
    { id: 1, name: rootName, start: 0, end: cursor + 6, error: fail },
    ...calls,
    { id: 100, parent: 1, name: 'Format envelope', start: 5, end: 7 },
  ];
}
