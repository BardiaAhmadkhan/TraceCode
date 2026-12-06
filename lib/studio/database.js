import { Worker } from 'node:worker_threads';
export class DatabaseSession {
  constructor(root, target) {
    this.worker = new Worker(new URL('./database-worker.js', import.meta.url), {
      workerData: { root, target },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    this.pending = new Map();
    this.next = 0;
    this.worker.on('message', (m) => {
      const q = this.pending.get(m.id);
      if (!q) return;
      clearTimeout(q.timer);
      this.pending.delete(m.id);
      m.error ? q.reject(new Error(m.error)) : q.resolve(m.result);
    });
    this.worker.once('error', (e) => this.end(e));
    this.worker.once('exit', () => this.end(new Error('Database workspace stopped.')));
  }
  end(error) {
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }
  request(op, args = {}) {
    if (this.closed || this.pending.size >= 5)
      return Promise.reject(new Error('Database workspace is busy or stopped.'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.end(new Error('Database operation exceeded its time budget.'));
          void this.worker.terminate();
        },
        op === 'open' ? 45000 : 5000,
      );
      this.pending.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, op, args });
    });
  }
  async close() {
    this.end(new Error('Database workspace closed.'));
    await this.worker.terminate();
  }
}
