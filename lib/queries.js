import { explainSource } from './reasoning/source-evidence.js';
import { z } from 'zod';
import { trace, impact, context, graph, mermaid, compare } from './analysis.js';
import { InputError, traceIdPattern, spanIdPattern, typePattern } from './otlp.js';
import { searchSpans, spanLinks, linkSummary, signals } from './discovery.js';
import { linkedExecution } from './linked-work.js';
import { investigate } from './investigation.js';
import { childTiming } from './timing.js';

const id = z.string().regex(traceIdPattern);
const name = z.string().min(1).max(200);
const spanId = z.string().regex(spanIdPattern);
const page = {
  limit: z.number().int().min(1).max(100).optional(),
  offset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 100)
    .optional(),
};
export const queries = {
  list_features: {
    description: 'List named features observed in the retained archive and their trace counts.',
    shape: {},
    run: (store) => ({ features: store.features() }),
  },
  list_traces: {
    description: 'Page through recent traces, optionally filtering by an observed feature.',
    shape: {
      feature: name.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
    run: (store, args) => store.list(args),
  },
  get_trace: {
    description:
      'Read observed spans, source attributions, parent IDs, service versions, and missing or cyclic parents.',
    shape: { traceId: id },
    run: (store, a) => trace(store, a.traceId),
  },
  search_spans: {
    description:
      'Find individual operations by exact service, recorded span status, HTTP response code, error type, trace ID or observed feature. A feature can be elsewhere in the same trace. All operation filters must match one span. Returns source locations and stable IDs.',
    shape: {
      traceId: id.optional(),
      feature: name.optional(),
      service: name.optional(),
      status: z.enum(['unset', 'ok', 'error']).optional(),
      httpStatus: z.number().int().min(100).max(599).optional(),
      errorType: z.string().regex(typePattern).optional(),
      ...page,
    },
    run: searchSpans,
  },
  get_span_links: {
    description:
      'Follow explicit OpenTelemetry links from one span or find retained spans linking to it. Includes unresolved target IDs and recording limits. Links do not establish parentage.',
    shape: { traceId: id, spanId, direction: z.enum(['outgoing', 'incoming']).optional(), ...page },
    run: spanLinks,
  },
  get_linked_execution: {
    description:
      'Follow consumer links and producer-parent relationships downstream from a publisher, through bounded worker branches and subsequent publishers. Returns the exact linked spans, shared-input boundaries and coverage limits. Worker failures are observations in related work.',
    shape: { traceId: id, spanId },
    run: linkedExecution,
  },
  investigate_trace: {
    description:
      'Rank observed failure sites, timing and call-count changes, and path changes against earlier comparable runs. Supply timingSpanId to prioritize timing within the selected branch. Includes a representative baseline, interval replay evidence and coverage limits.',
    shape: { traceId: id, timingSpanId: spanId.optional() },
    run: (store, a) => investigate(store, a.traceId, a.timingSpanId),
  },
  get_source: {
    description: 'Read a digest-checked excerpt for one observed span in the configured checkout.',
    shape: { traceId: id, spanId: z.string().regex(/^[0-9a-f]{16}$/) },
    run(store, a) {
      const found = store.sql
        .prepare('SELECT record,capture FROM spans WHERE trace=? AND id=?')
        .get(a.traceId, a.spanId);
      if (!found) {
        if (!store.sql.prepare('SELECT 1 FROM traces WHERE id=?').get(a.traceId))
          throw new InputError('Trace not found in this archive.', 404);
        throw new InputError('Span not found in this trace.', 404);
      }
      const span = JSON.parse(found.record);
      const children = store.sql
        .prepare(
          "SELECT start,finish AS end,service,json_extract(record,'$.clockId') AS clockId FROM spans WHERE trace=? AND parent=? ORDER BY start,id",
        )
        .all(a.traceId, a.spanId);
      return {
        traceId: a.traceId,
        spanId: a.spanId,
        source: span.source,
        signals: signals(span),
        links: linkSummary(store, a.traceId, a.spanId, {
          capture: found.capture,
          linkLoss: span.linkLoss,
        }),
        timing: childTiming(span, children),
        excerpt: store.sources.excerpt(span.source, 5),
      };
    },
  },
  explain_source: {
    description:
      'Connect one position in an exact source revision to recorded actions, service calls, database operations and saved workflow steps. Returns supporting paths, suggested checks and evidence gaps. Omit sourceHash to use the current checkout bytes.',
    shape: {
      file: z.string().min(1).max(2048),
      line: z.number().int().min(1).max(2147483647),
      column: z.number().int().min(1).max(2147483647).optional(),
      sourceHash: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    },
    run: explainSource,
  },
  find_impact: {
    description: 'Find observed ancestor features for an exact repository file and optional symbol.',
    shape: {
      file: z.string().min(1).max(2048),
      symbol: name.optional(),
    },
    run: (store, a) => impact(store, a.file, a.symbol),
  },
  get_context: {
    description:
      'Return budgeted execution evidence. An optional spanId focuses the packet on that call, its observed parents and immediate children.',
    shape: {
      traceId: id,
      maxChars: z.number().int().min(1200).max(48000).optional(),
      spanId: z
        .string()
        .regex(/^[0-9a-f]{16}$/)
        .optional(),
    },
    run: (store, a) => context(store, a.traceId, a.maxChars, a.spanId),
  },
  get_graph: {
    description: 'Return observed architecture nodes, counted parent edges and a Mermaid flowchart.',
    shape: { traceId: id.optional() },
    run(store, a) {
      const map = graph(store, a.traceId);
      return { ...map, mermaid: mermaid(map) };
    },
  },
  compare_traces: {
    description: 'Compare rooted paths, call counts and errors between baseline and candidate traces.',
    shape: { before: id, after: id },
    run: (store, a) => compare(store, a.before, a.after),
  },
};

const inputSchemas = new Map(
  Object.entries(queries).map(([key, spec]) => [key, z.object(spec.shape).strict()]),
);

export function parseQuery(name, args) {
  if (!Object.hasOwn(queries, name)) throw new InputError('Unknown query.', 404);
  const parsed = inputSchemas.get(name).safeParse(args);
  if (!parsed.success)
    throw new InputError(
      parsed.error.issues.map((i) => (i.path.join('.') || 'arguments') + ': ' + i.message).join(', '),
    );
  return parsed.data;
}

export function query(name, store, args) {
  const parsed = parseQuery(name, args);
  return store.readSnapshot(() => queries[name].run(store, parsed));
}

export function readArguments(entries) {
  const args = Object.create(null);
  for (const [key, value] of entries) {
    if (key in args) throw new InputError('Repeated argument: ' + key);
    args[key] =
      ['maxChars', 'limit', 'offset', 'httpStatus', 'line', 'column'].includes(key) &&
      /^\d+$/.test(value)
        ? Number(value)
        : value;
  }
  return args;
}

export function workbenchUrl(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new InputError('Use a loopback HTTP workbench URL, for example http://127.0.0.1:4319.');
  }
  return url.origin;
}

export async function remoteQuery(base, name, args) {
  const url = new URL('/api/query/' + name, workbenchUrl(base));
  for (const [key, value] of Object.entries(args))
    if (value !== undefined) url.searchParams.set(key, String(value));
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  } catch {
    throw new Error(
      'Could not reach TraceCode at ' + url.origin + '. Start the workbench and check --url.',
    );
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Query failed.');
  return data;
}
