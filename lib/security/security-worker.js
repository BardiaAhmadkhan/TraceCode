import { parentPort, workerData } from 'node:worker_threads';
import { SourceMonitor } from './source-monitor.js';
const monitor = new SourceMonitor(workerData.root, (state) => parentPort.postMessage(state), {
  baseline: workerData.baseline,
});
parentPort.on('message', (m) => {
  if (m.op === 'change') monitor.change(m.file);
  if (m.op === 'refresh') monitor.reconcile();
});
