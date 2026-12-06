import { parentPort, workerData } from 'node:worker_threads';
import { Store } from '../lib/store.js';
import { pack, span, tid } from './fixtures.js';

const store = new Store(workerData);
try {
  for (let i = 1; i <= 20; i++)
    store.ingest(pack([span(i, { traceId: tid(1) }), span(i, { traceId: tid(workerData.id) })]));
  parentPort.postMessage('done');
} finally {
  store.close();
}
