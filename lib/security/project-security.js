import { EditReview } from './edit-review.js';
import { Worker } from 'node:worker_threads';
import { inventory, isManifest, manifestSignals, securityBrief, presentationOnly } from './profile.js';
import { readText } from '../coding/files.js';
import { rules } from './rules.js';
export class ProjectSecurity {
  constructor(project) {
    this.snapshot = project.snapshot;
    const names = [...this.snapshot.files.keys()];
    this.scopes = inventory(names);
    this.manifests = names.filter(isManifest);
    this.edits = new EditReview(this.snapshot.origin);
    this.declarations = new Map();
    this.retries = 0;
    this.report = { phase: 'checking', checked: 0, skipped: 0, partial: 0, total: 0, items: [] };
    this.start();
  }
  start() {
    if (this.closed) return;
    let worker;
    const failed = () => {
      if (this.worker !== worker || this.closed) return;
      this.worker = null;
      void worker?.terminate().catch(() => {});
      this.report = { ...this.report, phase: 'unavailable' };
      this.version = (this.version ?? 0) + 1;
      if (this.retries++ < 2) {
        this.retry = setTimeout(() => this.start(), 2000 * this.retries);
        this.retry.unref();
      }
    };
    try {
      worker = new Worker(new URL('./security-worker.js', import.meta.url), {
        workerData: {
          root: this.snapshot.origin,
          baseline: new Map(
            [...this.snapshot.files].map(([file, meta]) => [
              file,
              { hash: meta.hash, stamp: this.snapshot.captureStamps?.get(file) },
            ]),
          ),
        },
        execArgv: [],
      });
      this.worker = worker;
      worker.on('message', ({ scopes, reads, workspaceRevision, ...report }) => {
        if (this.worker !== worker || this.closed) return;
        this.workspaceRevision = workspaceRevision;
        this.scopes = new Map(scopes.map(([d, caps]) => [d, new Set(caps)]));
        this.declarations.clear();
        this.hasInventory = true;
        const signature = JSON.stringify(report);
        if (signature !== this.signature || this.report.phase === 'unavailable') {
          this.signature = signature;
          this.connections = report.items
            .filter((r) => r.sourceHash)
            .map((r) => ({
              file: r.file,
              line: r.line,
              column: r.column,
              hash: r.sourceHash,
              rule: r.rule,
              title: rules[r.rule]?.title,
            }));
          this.report = {
            ...report,
            items: report.items.map(({ sourceHash, ...r }) => ({ ...r, ...rules[r.rule] })),
          };
          this.version = (this.version ?? 0) + 1;
        }
      });
      worker.on('error', failed);
      worker.on('exit', failed);
      worker.unref();
    } catch {
      this.worker = worker;
      failed();
    }
  }
  brief(packet, task) {
    if (this.hasInventory || presentationOnly(packet, task))
      return securityBrief(this.scopes, packet, task);
    const scopes = new Map(this.scopes);
    const files = [
      packet.selection?.file,
      ...(packet.ledger ?? []).slice(0, 12).map((r) => r.file),
    ].filter(Boolean);
    const declarations = new Map(this.declarations);
    // A first request can arrive before the background inventory. Read only
    // nearby small captured manifests and cache their declarations.
    for (const f of this.manifests) {
      if (declarations.size >= 6) break;
      if (declarations.has(f)) continue;
      const slash = f.lastIndexOf('/'),
        prefix = slash < 0 ? '' : f.slice(0, slash + 1);
      if (files.length && prefix && !files.some((file) => file.startsWith(prefix))) continue;
      if (this.snapshot.files.get(f).size > 65536) continue;
      try {
        const caps = manifestSignals(f, readText(this.snapshot.root, f).text);
        declarations.set(f, caps);
        this.declarations.set(f, caps);
      } catch {}
    }
    return securityBrief(this.withDeclarations(scopes, declarations), packet, task);
  }
  withDeclarations(scopes, declarations) {
    for (const [f, signals] of declarations) {
      const slash = f.lastIndexOf('/'),
        scope = slash < 0 ? '' : f.slice(0, slash);
      scopes.set(scope, new Set([...(scopes.get(scope) ?? []), ...signals]));
    }
    return scopes;
  }
  state() {
    const { items, ...status } = this.report;
    return { ...status, revision: this.version ?? 0 };
  }
  review(file, before, after) {
    return this.edits.review(file, before, after);
  }
  changed(file) {
    try {
      this.worker?.postMessage({ op: 'change', file });
    } catch {
      /* The periodic inventory covers worker restarts. */
    }
  }
  async close() {
    this.closed = true;
    clearTimeout(this.retry);
    const worker = this.worker;
    this.worker = null;
    await Promise.all([worker?.terminate(), this.edits.close()]);
  }
}
