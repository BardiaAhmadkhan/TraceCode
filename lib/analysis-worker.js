import { sourceEvidence } from './reasoning/source-evidence.js';
import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './store.js';
import { query } from './queries.js';

const store = new Store({ ...workerData, readOnly: true });
parentPort.on('message', ({ id, name, args, sites }) => {
  try {
    parentPort.postMessage({
      id,
      data: sites ? sourceEvidence(store, sites) : query(name, store, args),
    });
  } catch (error) {
    // A reader can be temporarily unavailable while another process performs maintenance.
    const busy = [5, 6].includes((error.errcode ?? 0) & 255);
    const status = busy ? 503 : (error.status ?? 500);
    parentPort.postMessage({
      id,
      error: {
        status,
        message: busy
          ? 'Archive is busy. Retry the query.'
          : status === 500
            ? 'Archive analysis failed.'
            : error.message,
      },
    });
    if (status === 500) console.error(error);
  }
});
parentPort.once('close', () => store.close());
