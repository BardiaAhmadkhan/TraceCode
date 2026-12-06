import { Worker } from 'node:worker_threads';
export function readLayout(schema, focus, signal, direction = 'RIGHT') {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./graph-worker.js', import.meta.url), {
      workerData: {
        tables: schema.tables.map((t) => ({ id: t.id })),
        edges: schema.edges.map(({ from, to }) => ({ from, to })),
        focus,
        direction,
      },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    const finish = (fn, v) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      void worker.terminate();
      fn(v);
    };
    const abort = () => finish(reject, new Error('Schema layout cancelled.'));
    const timer = setTimeout(
      () => finish(reject, new Error('Schema layout exceeded its time limit.')),
      18000,
    );
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', (v) => finish(resolve, v));
    worker.once('error', (e) => finish(reject, e));
  });
}
