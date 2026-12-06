import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createNodeTracer } from '../../sdk/node.js';

async function quoteParcel(tracer, lookup, waitMs) {
  return tracer.span(
    { name: 'Quote parcel', layer: 'server', feature: 'example.pricing.quote' },
    async (ctx) => {
      const tariff = await tracer.span(
        {
          name: 'Lookup shipping tariff',
          kind: 'client',
          layer: 'database',
          attributes: { 'db.system.name': 'sqlite', 'db.operation.name': 'SELECT' },
        },
        async () => {
          // Deliberately simulate a slow dependency while preserving the real route and query.
          await delay(waitMs);
          return lookup.get('local');
        },
      );
      if (tariff.cents !== 850) throw new Error('Unexpected example tariff.');
      return ctx.traceId;
    },
  );
}

export async function recordLatencyExample(origin, root) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      "CREATE TABLE tariffs(zone TEXT PRIMARY KEY,cents INTEGER NOT NULL); INSERT INTO tariffs VALUES ('local',850)",
    );
    const lookup = db.prepare('SELECT cents FROM tariffs WHERE zone=?');
    const tracer = createNodeTracer({
      service: 'pricing-example',
      version: '1',
      root,
      endpoint: origin + '/v1/traces',
    });
    const traceIds = [];
    for (const latency of [3, 4, 5, 3, 5, 4, 3, 4, 5, 4, 3, 5, 85]) {
      traceIds.push(await quoteParcel(tracer, lookup, latency));
      const stats = await tracer.flush();
      if (stats.dropped) throw new Error('The collector did not accept all example spans.');
    }
    return { traceId: traceIds.at(-1), referenceTraceIds: traceIds.slice(0, -1) };
  } finally {
    db.close();
  }
}
