import { sourceEvidence } from './reasoning/source-evidence.js';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { InputError } from './otlp.js';
import { parseQuery, query } from './queries.js';

const cutoff = 4096,
  capacity = 8;

// Interactive single-trace reads and ingestion remain on the collector. A large
// historical read gets its own pinned, read-only WAL snapshot in a dedicated worker.
export class AnalysisReader {
  constructor(store, db) {
    this.store = store;
    this.file = db === ':memory:' ? null : path.resolve(db);
    this.size = store.sql.prepare('SELECT coalesce(sum(count),0) AS spans FROM traces');
    this.revision = store.sql.prepare(
      'SELECT data_version AS external,total_changes() AS local FROM pragma_data_version',
    );
    this.byKey = new Map();
    this.byId = new Map();
    this.nextId = 0;
    this.closed = false;
  }
  run(name, args) {
    if (this.closed) throw new InputError('The workbench is closing.', 503);
    const heavy =
      name === 'explain_source' ||
      name === 'investigate_trace' ||
      name === 'get_linked_execution' ||
      name === 'find_impact' ||
      name === 'search_spans' ||
      (name === 'get_graph' && !args.traceId);
    if (!this.file || !heavy || this.size.get().spans < cutoff) return query(name, this.store, args);
    return this.schedule({ name, args: parseQuery(name, args) });
  }
  sourceEvidence(sites) {
    if (this.closed) throw new InputError('The workbench is closing.', 503);
    if (!this.file || this.size.get().spans < cutoff) return sourceEvidence(this.store, sites);
    return this.schedule({ sites });
  }
  schedule(job) {
    const version = this.revision.get();
    const key = JSON.stringify([job, version.external, version.local]);
    if (this.byKey.has(key)) return this.byKey.get(key);
    if (this.byId.size >= capacity)
      throw new InputError('Archive analysis queue is full. Retry the query.', 503);
    clearTimeout(this.idle);
    const worker = this.worker ?? this.startWorker(),
      id = ++this.nextId;
    const promise = new Promise((resolve, reject) => {
      this.byId.set(id, { key, resolve, reject });
    });
    this.byKey.set(key, promise);
    try {
      worker.postMessage({ id, ...job });
    } catch {
      this.unavailable(worker);
    }
    return promise;
  }
  startWorker() {
    const worker = new Worker(new URL('./analysis-worker.js', import.meta.url), {
      execArgv: [],
      workerData: { root: this.store.sources.root, db: this.file, maxSpans: this.store.maxSpans },
    });
    this.worker = worker;
    worker.on('message', (message) => {
      if (this.worker !== worker) return;
      const pending = this.byId.get(message.id);
      if (!pending) return;
      this.byId.delete(message.id);
      this.byKey.delete(pending.key);
      if (message.error) pending.reject(new InputError(message.error.message, message.error.status));
      else pending.resolve(message.data);
      if (!this.byId.size) {
        this.idle = setTimeout(() => {
          if (this.worker === worker && !this.byId.size) {
            this.worker = null;
            void worker.terminate();
          }
        }, 60000);
        this.idle.unref();
      }
    });
    worker.on('error', (error) => {
      console.error('TraceCode archive reader:', error.message);
      this.unavailable(worker);
    });
    worker.on('exit', () => this.unavailable(worker));
    return worker;
  }
  unavailable(worker) {
    if (this.worker !== worker) return;
    clearTimeout(this.idle);
    this.worker = null;
    for (const job of this.byId.values())
      job.reject(new InputError('Archive analysis reader unavailable. Retry the query.', 503));
    this.byId.clear();
    this.byKey.clear();
    void worker.terminate();
  }
  async close() {
    this.closed = true;
    clearTimeout(this.idle);
    const worker = this.worker;
    if (worker) {
      this.worker = null;
      for (const job of this.byId.values())
        job.reject(new InputError('The workbench is closing.', 503));
      this.byId.clear();
      this.byKey.clear();
      await worker.terminate();
    }
  }
}
