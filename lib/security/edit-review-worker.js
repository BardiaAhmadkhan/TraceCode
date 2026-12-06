import { parentPort } from 'node:worker_threads';
import { newCodeFindings } from './code-review.js';
parentPort.on('message', async ({ key, file, before, after, bindings }) => {
  try {
    parentPort.postMessage({ key, findings: await newCodeFindings(file, before, after, bindings) });
  } catch {
    parentPort.postMessage({ key, findings: null });
  }
});
