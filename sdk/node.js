import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getCallSites } from 'node:util';
import { begin, childFetch, createExporter, header, readParent, thrownErrorType } from './wire.js';

const internalFiles = new Set([import.meta.url, new URL('./wire.js', import.meta.url).href]);

export function createNodeTracer(options) {
  const scope = new AsyncLocalStorage();
  const exporter = createExporter(options);
  const root = path.resolve(options.root ?? process.cwd());
  const origins = new Set((options.propagateTo ?? []).map((value) => new URL(value).origin));
  function capture() {
    for (const site of getCallSites(16)) {
      if (internalFiles.has(site.scriptName)) continue;
      const filename = site.scriptName.startsWith('file:')
        ? fileURLToPath(site.scriptName)
        : site.scriptName;
      if (!path.isAbsolute(filename)) continue;
      const file = path.relative(root, filename).split(path.sep).join('/');
      if (file.startsWith('../') || path.isAbsolute(file) || file.split('/').includes('node_modules'))
        continue;
      return { file, line: site.lineNumber, column: site.columnNumber };
    }
  }
  async function run(spec, parent, operation) {
    const span = begin({ ...spec, source: spec.source ?? capture() }, parent);
    let failed = false;
    let thrownType;
    const ctx = {
      ...span.context,
      fail() {
        failed = true;
      },
    };
    try {
      return await scope.run(ctx, () => operation(ctx));
    } catch (error) {
      failed = true;
      thrownType = thrownErrorType(error);
      throw error;
    } finally {
      exporter.put(span.finish(failed, thrownType), ctx);
    }
  }
  return {
    span(spec, operation) {
      return run(spec, scope.getStore(), operation);
    },
    incoming(traceparent, spec, operation) {
      return run({ kind: 'server', layer: 'server', ...spec }, readParent(traceparent), operation);
    },
    fetch(input, init, spec) {
      return childFetch(run, scope.getStore(), (origin) => origins.has(origin), input, init, spec);
    },
    traceparent() {
      const ctx = scope.getStore();
      return ctx && header(ctx);
    },
    flush: exporter.flush,
  };
}
