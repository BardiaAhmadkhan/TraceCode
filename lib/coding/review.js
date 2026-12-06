import { Worker } from 'node:worker_threads';
import { compareSamples } from '../analysis.js';
import { click, controlOrigin, matchesAction, actionSample } from './review-action.js';

export class ChangeReview {
  constructor(p) {
    const { origin, root, files, sourceStamps, objectIds, ignoredDirs } = p.snapshot;
    this.jobs = new Map();
    this.next = 0;
    this.project = p.id;
    const archive = p.archive.store.sql
      .prepare('PRAGMA database_list')
      .all()
      .find((d) => d.name === 'main')?.file;
    this.worker = new Worker(new URL('./review-worker.js', import.meta.url), {
      workerData: { snapshot: { origin, root, files, sourceStamps, objectIds, ignoredDirs }, archive },
      execArgv: [],
    });
    this.worker.on('message', (m) => {
      const job = this.jobs.get(m.id);
      if (!job) return;
      this.jobs.delete(m.id);
      clearTimeout(job.timer);
      if (m.error) job.reject(new Error(m.error));
      else job.resolve(m.value);
    });
    this.worker.on('error', () => this.fail('The change review stopped. Scan again.'));
    this.worker.on('exit', () => this.fail('The project changed or the review closed.'));
  }
  call(method, args) {
    if (this.closed) return Promise.reject(new Error('The change review has closed.'));
    if (this.jobs.size >= 8)
      return Promise.reject(new Error('A review is in progress. Try again in a moment.'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail('The scan exceeded its time limit. Try a smaller project folder.');
        void this.worker.terminate();
      }, 30000);
      this.jobs.set(id, { resolve, reject, timer });
      try {
        this.worker.postMessage({ id, method, args });
      } catch (e) {
        clearTimeout(timer);
        this.jobs.delete(id);
        reject(e);
      }
    });
  }
  fail(message) {
    this.closed = true;
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.reject(new Error(message));
    }
    this.jobs.clear();
  }
  async close() {
    this.fail('The project changed or the review closed.');
    await this.worker.terminate();
  }
}

function runFacts(sample) {
  const codes = new Map();
  let errors = 0;
  for (const s of sample.spans) {
    if (s.httpStatus) codes.set(s.httpStatus, (codes.get(s.httpStatus) ?? 0) + 1);
    if (s.status === 'error') errors++;
  }
  return { operations: sample.spans.length, errors, responses: [...codes].sort((a, b) => a[0] - b[0]) };
}
export function resolvePick(p, a) {
  const raw = a.src ?? {},
    meta = p.snapshot.files.get(raw.file);
  if (!p.run || p.run.id !== a.run) throw new Error('The preview changed. Pick the item again.');
  if (
    !meta ||
    meta.hash !== raw.hash ||
    !Number.isSafeInteger(raw.line) ||
    raw.line < 1 ||
    !Number.isSafeInteger(raw.column) ||
    raw.column < 1
  )
    throw new Error(
      'This item has no matching source annotation. Choose a recorded interaction or open Source files.',
    );
  const label =
    typeof raw.label === 'string'
      ? raw.label.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80)
      : 'Selected item';
  if (raw.flet) {
    const c = raw.flet;
    if (
      !p.run.target?.legacyFlet ||
      typeof c.id !== 'string' ||
      c.id.length > 96 ||
      !/^[a-f0-9]{32}$/.test(c.view) ||
      !/^[a-f0-9]{64}$/.test(c.binding) ||
      c.source?.file !== raw.file ||
      c.source.hash !== raw.hash ||
      c.source.line !== raw.line ||
      !Array.isArray(c.handlers) ||
      c.handlers.length > 8
    )
      throw Error('The live control changed. Choose it again.');
    const prior = p.run.controlEvents?.get(JSON.stringify([c.view, c.id, c.binding]));
    if (prior && p.run.interactions.includes(prior.traceId))
      return {
        selection: { kind: 'interaction', traceId: prior.traceId, rootSpanId: prior.rootSpanId },
        label,
        evidence: 'recorded',
      };
    return {
      selection: {
        kind: 'control',
        framework: 'Flet',
        view: c.view,
        id: c.id,
        label,
        source: c.source,
        handlers: c.handlers,
      },
      label,
      evidence: 'binding',
    };
  }
  const stmt = p.archive.store.sql.prepare(
    "SELECT record FROM spans WHERE trace=? AND layer='ui' AND (parent IS NULL OR file=?)",
  );
  for (const id of raw.feature ? p.run.interactions : []) {
    const spans = stmt.all(id, raw.file).map((r) => JSON.parse(r.record));
    const origins = new Set();
    for (const s of spans) {
      const ref = s.source;
      if (
        ref?.file !== raw.file ||
        ref.line !== raw.line ||
        ref.column !== raw.column ||
        ref.captureHash !== meta.hash ||
        !['runtime-hash', 'map-content', 'workspace-at-ingest'].includes(ref.verification)
      )
        continue;
      if (!s.parentId) origins.add(s.spanId);
      else if (s.name.startsWith('Annotated ancestor ')) origins.add(s.parentId);
    }
    const roots = spans.filter(
      (s) =>
        !s.parentId &&
        origins.has(s.spanId) &&
        s.name.startsWith('Click ') &&
        s.feature === raw.feature,
    );
    if (roots.length === 1)
      return {
        selection: { kind: 'interaction', traceId: id, rootSpanId: roots[0].spanId },
        label,
        evidence: 'recorded',
      };
    if (roots.length > 1) break;
  }
  return {
    selection: { kind: 'source', file: raw.file, line: raw.line, column: raw.column },
    label,
    evidence: raw.ancestor ? 'ancestor' : 'source',
  };
}
export function checkRecording(p, check) {
  if (!check || p.id !== check.project || p.run?.id !== check.run) return null;
  const state = { feature: check.feature, before: check.before, project: p.id, run: check.run };
  return p.archive.store.readSnapshot(() => {
    const store = p.archive.store;
    const unavailable = (message) => ({ ...state, phase: 'unavailable', message });
    let earlier;
    try {
      earlier = store.records(check.before);
    } catch {
      return unavailable('The earlier recording is no longer in this project archive.');
    }
    const roots = earlier.filter(
      (s) => click(s, check.feature) && (!check.rootSpanId || s.spanId === check.rootSpanId),
    );
    if (roots.length !== 1)
      return unavailable(
        'The earlier recording does not identify a single action. Record the intended action again.',
      );
    const original = roots[0],
      target = check.target ?? controlOrigin(store, original);
    if (
      !target &&
      earlier.some(
        (s) => s !== original && click(s, check.feature) && matchesAction(store, s, original, null),
      )
    )
      return unavailable(
        'The earlier controls share a feature and cannot be distinguished. Record the intended control on its own.',
      );
    if (target?.unresolved)
      return unavailable(
        'The original control could not be matched after the edit. Record its current version to start a new comparison.',
      );
    const left = actionSample(store, check.before, earlier, original);
    let ambiguous = false;
    if (!check.after) {
      const lookup = store.sql.prepare(
        "SELECT record FROM spans WHERE trace=? AND parent IS NULL AND layer='ui' AND feature=? AND json_extract(record,'$.name') LIKE 'Click %'",
      );
      for (const id of p.run.interactions.toReversed()) {
        if (id === check.before) continue;
        const hits = lookup
          .all(id, check.feature)
          .map((r) => JSON.parse(r.record))
          .filter((s) => matchesAction(store, s, original, target));
        if (hits.length === 1) {
          check.after = id;
          check.afterRoot = hits[0].spanId;
          break;
        }
        if (hits.length > 1) ambiguous = true;
      }
    }
    if (!check.after)
      return {
        ...state,
        phase: 'waiting',
        baseline: runFacts(left),
        ...(ambiguous && {
          message:
            'Several actions match this recording. Use the intended control on its own in the updated preview.',
        }),
      };
    let newer;
    try {
      newer = store.records(check.after);
    } catch {
      return unavailable('The newer recording is no longer in this project archive.');
    }
    const candidates = newer.filter(
      (s) =>
        click(s, check.feature) &&
        (!check.afterRoot || s.spanId === check.afterRoot) &&
        matchesAction(store, s, original, target),
    );
    if (candidates.length !== 1)
      return unavailable('The newer recording does not identify a single matching action.');
    const right = actionSample(store, check.after, newer, candidates[0]);
    const observed = compareSamples(left, right);
    const pathRows = (items) =>
      items.slice(0, 12).map((i) => ({
        name: i.path.join(' → '),
        service: i.service,
        count: i.count,
        beforeCount: i.beforeCount,
        errors: i.errors,
        beforeErrors: i.beforeErrors,
      }));
    return {
      ...state,
      after: check.after,
      rootSpanId: original.spanId,
      afterRoot: candidates[0].spanId,
      outside: { before: earlier.length - left.spans.length, after: newer.length - right.spans.length },
      phase: 'compared',
      baseline: runFacts(left),
      current: runFacts(right),
      warnings: observed.warnings,
      paths: {
        added: observed.added.length,
        removed: observed.removed.length,
        changed: observed.changed.length,
      },
      samples: {
        added: pathRows(observed.added),
        removed: pathRows(observed.removed),
        changed: pathRows(observed.changed),
      },
    };
  });
}
