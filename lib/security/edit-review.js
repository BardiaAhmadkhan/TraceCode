import { workingBindings } from './python-bindings.js';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { authCandidate } from './auth-policy.js';

// A multi-file inventory cannot occupy this worker. Concurrent retries of the
// same exact edit share a job. The cache holds digests and local findings only.
export class EditReview {
  constructor(root) {
    this.root = root;
    this.jobs = new Map();
    this.answers = new Map();
  }
  start() {
    if (!this.worker) {
      const worker = new Worker(new URL('./edit-review-worker.js', import.meta.url), { execArgv: [] });
      this.worker = worker;
      worker.on('message', ({ key, findings }) => {
        if (this.worker !== worker) return;
        const job = this.jobs.get(key);
        if (!job) return;
        clearTimeout(job.watchdog);
        this.jobs.delete(key);
        if (Array.isArray(findings)) {
          this.answers.set(key, findings);
          if (this.answers.size > 24) this.answers.delete(this.answers.keys().next().value);
        }
        job.resolve(findings);
        if (!this.jobs.size) {
          this.idle = setTimeout(() => this.retire(worker), 15000);
          this.idle.unref();
        }
      });
      worker.on('error', () => this.retire(worker));
      worker.on('exit', () => this.retire(worker));
      worker.unref();
    }
    return this.worker;
  }
  review(file, before, after) {
    if (this.closed) return Promise.resolve(null);
    if (this.root && /\.pyw?$/i.test(file) && authCandidate(file, after))
      return workingBindings(this.root, file, before + '\n' + after).then((bindings) =>
        this.dispatch(file, before, after, bindings),
      );
    return this.dispatch(file, before, after, []);
  }
  dispatch(file, before, after, bindings) {
    if (this.closed) return Promise.resolve(null);
    const hash = createHash('sha256')
      .update(bindings.join(','))
      .update('\0')
      .update(file)
      .update('\0')
      .update(before)
      .update('\0')
      .update(after)
      .digest('hex');
    if (this.answers.has(hash)) return Promise.resolve(structuredClone(this.answers.get(hash)));
    let job = this.jobs.get(hash);
    if (!job) {
      if (this.jobs.size >= 4) return Promise.resolve(null);
      clearTimeout(this.idle);
      let worker;
      try {
        worker = this.start();
      } catch {
        return Promise.resolve(null);
      }
      const { promise, resolve } = Promise.withResolvers();
      job = { promise, resolve, watchdog: setTimeout(() => this.retire(worker), 8000) };
      this.jobs.set(hash, job);
      try {
        worker.postMessage({ key: hash, file, before, after, bindings });
      } catch {
        this.retire(worker);
      }
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), authCandidate(file, after) ? 2000 : 700);
      job.promise.then((result) => {
        clearTimeout(timer);
        resolve(result === null ? null : structuredClone(result));
      });
    });
  }
  retire(worker) {
    if (!worker || this.worker !== worker) return;
    clearTimeout(this.idle);
    this.worker = null;
    for (const job of this.jobs.values()) {
      clearTimeout(job.watchdog);
      job.resolve(null);
    }
    this.jobs.clear();
    this.stopping = Promise.all([this.stopping, worker.terminate().catch(() => {})]).then(() => {});
  }
  async close() {
    this.closed = true;
    this.retire(this.worker);
    await this.stopping;
    this.answers.clear();
  }
}
