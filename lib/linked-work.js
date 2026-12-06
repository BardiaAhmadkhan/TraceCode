import { InputError } from './otlp.js';

// The budget belongs to a request, including all the steps in a recorded workflow.
const limits = Object.freeze({
  producers: 128,
  references: 192,
  workers: 24,
  operations: 384,
  ancestry: 256,
  hops: 3,
});
const key = (s) => s.traceId + '/' + s.spanId;
const display = (value) => value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').slice(0, 170);
const endpoint = (s) => ({
  traceId: s.traceId,
  spanId: s.spanId,
  name: display(s.name),
  service: display(s.service),
});

const batch = (s) => s.batchSize !== undefined && s.batchSize !== 1;

export function deliveryBoundaries(
  producer,
  producerCapture,
  consumer,
  consumerCapture,
  inputs,
  relation,
) {
  const reasons = [];
  if (inputs > 1) reasons.push('multiple recorded links');
  if (inputs === 1 && relation === 'parent') reasons.push('input link refers to another context');
  if (consumer.linkLoss) reasons.push('missing input links');
  if (batch(consumer)) reasons.push('consumer reported ' + consumer.batchSize + ' messages');
  if (batch(producer)) reasons.push('producer reported ' + producer.batchSize + ' messages');
  if (
    consumerCapture < 3 ||
    producerCapture < 3 ||
    (consumerCapture === 3 && consumer.batchSize === undefined) ||
    (producerCapture === 3 && producer.batchSize === undefined)
  )
    reasons.push('batch metadata predates this recorder');
  return reasons;
}

export class LinkedWork {
  constructor(store) {
    this.remaining = { ...limits };
    this.span = store.sql.prepare('SELECT record,capture FROM spans WHERE trace=? AND id=?');
    this.parent = store.sql.prepare('SELECT parent FROM spans WHERE trace=? AND id=?');
    this.references = store.sql.prepare(
      'SELECT trace AS traceId,span AS spanId FROM span_links WHERE ref_trace=? AND ref_span=? ORDER BY trace,span LIMIT ?',
    );
    this.consumers = store.sql.prepare(
      "SELECT id AS spanId FROM spans WHERE trace=? AND parent=? AND json_extract(record,'$.kind')=5 ORDER BY id LIMIT ?",
    );
    this.linkCount = store.sql.prepare('SELECT count(*) AS n FROM span_links WHERE trace=? AND span=?');
    this.directConsumers = store.sql
      .prepare(`SELECT c.id FROM json_each(?) j CROSS JOIN spans c ON c.trace=? AND c.id=j.value
       JOIN spans p ON p.trace=c.trace AND p.id=c.parent
       WHERE (c.capture>=4 OR (c.capture=3 AND json_type(c.record,'$.batchSize') IS NOT NULL))
       AND (p.capture>=4 OR (p.capture=3 AND json_type(p.record,'$.batchSize') IS NOT NULL)) AND NOT EXISTS (SELECT 1 FROM span_links l
         WHERE l.trace=c.trace AND l.span=c.id AND (l.ref_trace<>c.trace OR l.ref_span<>c.parent))`);
    this.children = store.sql.prepare(
      'SELECT record FROM spans WHERE trace=? AND parent=? ORDER BY id LIMIT ?',
    );
  }
  separateConsumers(trace, byId) {
    const consumers = trace.spans.filter((s) => s.kind === 5),
      separate = new Set(consumers.map((s) => s.spanId));
    const candidates = consumers.filter((s) => {
      const parent = byId.get(s.parentId);
      return parent?.kind === 4 && !batch(parent) && !batch(s) && !s.linkLoss;
    });
    if (candidates.length)
      for (const { id } of this.directConsumers.all(
        JSON.stringify(candidates.map((s) => s.spanId)),
        trace.traceId,
      ))
        separate.delete(id);
    return separate;
  }
  candidates(producer, limit) {
    const { traceId, spanId } = producer;
    // Both ordered index scans stop at limit. Merge IDs before reading any span bodies.
    const entries = new Map();
    for (const ref of this.references.all(traceId, spanId, limit))
      entries.set(key(ref), { ...ref, relation: 'link' });
    for (const child of this.consumers.all(traceId, spanId, limit)) {
      const ref = { traceId, spanId: child.spanId };
      entries.set(key(ref), { ...ref, relation: entries.has(key(ref)) ? 'parent-and-link' : 'parent' });
    }
    return [...entries.values()].sort(
      (a, b) => a.traceId.localeCompare(b.traceId) || a.spanId.localeCompare(b.spanId),
    );
  }
  fromProducer({ traceId, spanId }) {
    const row = this.span.get(traceId, spanId);
    if (!row) throw new InputError('Publishing operation not found in this archive.', 404);
    const producer = JSON.parse(row.record);
    if (producer.kind !== 4) throw new InputError('Choose an OpenTelemetry producer span.');
    return this.follow([producer]);
  }
  follow(producers) {
    const edges = [],
      workers = new Map(),
      cut = new Set(),
      seen = new Set();
    const queue = producers.map((span) => ({ span, hop: 1 }));
    let examined = 0,
      withoutConsumer = 0,
      otherReferences = 0;
    for (let i = 0; i < queue.length; i++) {
      const { span: producer, hop } = queue[i];
      if (seen.has(key(producer))) continue;
      seen.add(key(producer));
      if (hop > limits.hops) {
        cut.add('hops');
        continue;
      }
      if (!this.remaining.producers) {
        cut.add('producers');
        break;
      }
      this.remaining.producers--;
      examined++;
      const remaining = this.remaining.references;
      const rows = this.candidates(producer, remaining + 1);
      if (!rows.length) {
        withoutConsumer++;
        continue;
      }
      const overflow = rows.length > remaining;
      if (overflow) cut.add('references');
      const producerCapture = this.span.get(producer.traceId, producer.spanId).capture;
      let typed = false;
      for (const candidate of rows.slice(0, remaining)) {
        this.remaining.references--;
        const row = this.span.get(candidate.traceId, candidate.spanId);
        const consumer = JSON.parse(row.record);
        if (consumer.kind !== 5) {
          otherReferences++;
          continue;
        }
        typed = true;
        const id = key(consumer);
        if (!workers.has(id)) {
          if (!this.remaining.workers) {
            cut.add('workers');
            continue;
          }
          this.remaining.workers--;
          const inputs = this.linkCount.get(consumer.traceId, consumer.spanId).n;
          const reasons = deliveryBoundaries(
            producer,
            producerCapture,
            consumer,
            row.capture,
            inputs,
            candidate.relation,
          );
          if (!reasons.length && consumer.traceId === producer.traceId) {
            const conflict = this.checkAncestry(producer, consumer, cut);
            if (conflict) reasons.push(conflict);
          }
          const scope = reasons.length ? 'boundary' : 'linked';
          const worker = {
            consumer: endpoint(consumer),
            scope,
            reasons,
            recordedLinks: inputs,
            operations: [],
            ...(consumer.linkLoss && { linkLoss: consumer.linkLoss }),
          };
          workers.set(id, worker);
          if (scope === 'linked') {
            Object.assign(worker, this.branch(consumer, cut));
            for (const op of worker.operations)
              if (op.kind === 4) queue.push({ span: op, hop: hop + 1 });
          }
        }
        edges.push({
          producer: endpoint(producer),
          consumer: endpoint(consumer),
          relation: candidate.relation,
          hop,
        });
      }
      if (!typed && !overflow) withoutConsumer++;
    }
    return {
      producersExamined: examined,
      withoutConsumer,
      otherReferences,
      edges,
      workers: [...workers.values()],
      limitedBy: [...cut],
    };
  }
  checkAncestry(producer, consumer, cut) {
    let id = producer.parentId;
    const seen = new Set();
    while (id) {
      if (id === consumer.spanId || seen.has(id)) return 'cyclic parent and publish evidence';
      if (!this.remaining.ancestry) {
        cut.add('ancestry');
        return 'parent path exceeded the search limit';
      }
      this.remaining.ancestry--;
      seen.add(id);
      id = this.parent.get(producer.traceId, id)?.parent;
    }
    return null;
  }
  branch(root, cut) {
    if (!this.remaining.operations) {
      cut.add('operations');
      return { operations: [], partial: true };
    }
    this.remaining.operations--;
    let partial = false,
      separateConsumers = 0;
    const branch = [root],
      seen = new Set([root.spanId]);
    for (let i = 0; i < branch.length; i++) {
      const parent = branch[i],
        remaining = this.remaining.operations;
      const rows = this.children.all(parent.traceId, parent.spanId, remaining + 1);
      if (rows.length > remaining) {
        partial = true;
        cut.add('operations');
      }
      for (const row of rows.slice(0, remaining)) {
        this.remaining.operations--;
        const child = JSON.parse(row.record);
        // A nested subscription may be processing an entirely different message in this ambient scope.
        // Its own producer link can bring it back into the graph independently.
        if (seen.has(child.spanId)) continue;
        if (child.kind === 5) {
          separateConsumers++;
          continue;
        }
        seen.add(child.spanId);
        branch.push(child);
      }
    }
    return {
      operations: branch,
      ...(partial && { partial }),
      ...(separateConsumers && { separateConsumers }),
    };
  }
}

export function linkedExecution(store, args) {
  return new LinkedWork(store).fromProducer(args);
}
