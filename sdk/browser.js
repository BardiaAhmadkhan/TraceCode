import { begin, childFetch, createExporter, thrownErrorType } from './wire.js';

import { inspectEvent } from './element.js';
export { enableInspection, inspectElement } from './element.js';
export { mountInspector } from './inspector.js';

export function createBrowserTracer(options) {
  const exporter = createExporter(options);
  const origins = new Set([
    location.origin,
    ...(options.propagateTo ?? []).map((value) => new URL(value).origin),
  ]);
  async function run(spec, parent, operation) {
    const span = begin(spec, parent);
    let failed = false;
    let thrownType;
    const ctx = {
      ...span.context,
      fail() {
        failed = true;
      },
      span(child, fn) {
        return run(child, span.context, fn);
      },
      fetch(input, init, child) {
        const resolved = input instanceof Request ? input : new URL(input, location.href);
        return childFetch(run, span.context, (origin) => origins.has(origin), resolved, init, child);
      },
    };
    try {
      return await operation(ctx);
    } catch (error) {
      failed = true;
      thrownType = thrownErrorType(error);
      throw error;
    } finally {
      exporter.put(span.finish(failed, thrownType), ctx);
    }
  }
  return {
    interaction(event, spec, operation) {
      const info = inspectEvent(event);
      return run(
        { feature: info?.feature, source: info?.source, layer: 'ui', ...spec },
        undefined,
        operation,
      );
    },
    flush: exporter.flush,
  };
}
