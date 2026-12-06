import { deliveryBoundaries } from '../linked-work.js';
import { InputError } from '../otlp.js';
import { maskedText } from '../security/credentials.js';
import { chooseChecks, maxSites } from './check-plan.js';
import { SourceObservations, interleave } from './observations.js';
import { RecordedOutcomes } from './outcomes.js';

export { maxSites };
const maxActions = 48,
  maxLookups = 1536,
  maxDepth = 40;
const accepted = new Set(['runtime-hash', 'map-content', 'workspace-at-ingest']);
const key = (s) => s.traceId + '/' + s.spanId;
const label = (s) =>
  maskedText(String(s ?? ''))
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
    .slice(0, 160);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sameStart = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  /^\d{1,20}$/.test(a) &&
  /^\d{1,20}$/.test(b) &&
  a.padStart(20, '0') === b.padStart(20, '0');
function operation(s) {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    name: label(s.name),
    service: label(s.service),
    layer: s.layer,
    status: s.status,
    ...(s.httpStatus && { httpStatus: s.httpStatus }),
    ...(s.database && { database: label(s.database) }),
    ...(s.operation && { operation: label(s.operation) }),
  };
}
class ObservationGraph {
  constructor(store) {
    const sql = store.sql;
    this.limited = new Set();
    this.observations = new SourceObservations(sql, this.limited);
    this.byId = sql.prepare('SELECT record,capture FROM spans WHERE trace=? AND id=?');
    this.inputs = sql.prepare(
      'SELECT ref_trace AS traceId,ref_span AS spanId FROM span_links WHERE trace=? AND span=? ORDER BY ref_trace,ref_span LIMIT 2',
    );
    this.receipt =
      sql.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='studio_workflows'").get() &&
      sql.prepare('SELECT receipt FROM studio_workflows WHERE id=?');
    this.roots = sql.prepare(
      "SELECT id FROM spans WHERE trace=? AND parent IS NULL AND layer='ui' AND json_extract(record,'$.workflowId')=? LIMIT 2",
    );
    this.cache = new Map();
    this.membership = new Map();
    this.withheld = new Set();
    this.lookups = 0;
  }
  load(trace, id) {
    if (!id) return null;
    const address = trace + '/' + id;
    if (!this.cache.has(address)) {
      if (++this.lookups > maxLookups) {
        this.limited.add('ancestry');
        return undefined;
      }
      const row = this.byId.get(trace, id);
      this.cache.set(address, row ? { ...JSON.parse(row.record), capture: row.capture } : null);
    }
    return this.cache.get(address);
  }
  workflow(root) {
    if (!root.workflowId || !this.receipt) return;
    if (!this.membership.has(root.workflowId)) {
      const r = this.receipt.get(root.workflowId);
      this.membership.set(root.workflowId, r ? JSON.parse(r.receipt) : null);
    }
    const record = this.membership.get(root.workflowId);
    if (!record || !Array.isArray(record.steps)) return;
    const position = record.steps.findIndex((s) => s.traceId === root.traceId);
    if (
      position < 0 ||
      record.steps.filter((s) => s.traceId === root.traceId).length !== 1 ||
      !sameStart(root.start, record.steps[position].start)
    )
      return;
    const roots = this.roots.all(root.traceId, root.workflowId);
    if (roots.length === 1 && roots[0].id === root.spanId)
      return {
        id: root.workflowId,
        step: position + 1,
        label: label(record.steps[position].label),
        ...(record.incomplete || record.overflow ? { incomplete: true } : {}),
      };
  }
  path(start) {
    const path = [],
      steps = [],
      seen = new Set();
    let current = start,
      hops = 0;
    while (current) {
      if (path.length >= maxDepth) {
        this.limited.add('depth');
        return;
      }
      const address = key(current);
      if (seen.has(address)) {
        this.withheld.add('cycle');
        return;
      }
      seen.add(address);
      path.push(current);
      if (current.kind === 5) {
        if (++hops > 3) {
          this.limited.add('delivery hops');
          return;
        }
        const links = this.inputs.all(current.traceId, current.spanId),
          parent = this.load(current.traceId, current.parentId);
        if (links.length > 1) {
          this.withheld.add('shared input');
          return;
        }
        const producer = links.length ? this.load(links[0].traceId, links[0].spanId) : parent;
        if (parent === undefined || producer === undefined) return;
        if (
          producer?.kind !== 4 ||
          (parent?.kind === 4 && key(parent) !== key(producer)) ||
          deliveryBoundaries(
            producer,
            producer.capture,
            current,
            current.capture,
            links.length,
            links.length ? 'link' : 'parent',
          ).length
        ) {
          this.withheld.add('unverified delivery');
          return;
        }
        steps.push('delivery');
        current = producer;
      } else if (current.parentId) {
        steps.push('parent');
        current = this.load(current.traceId, current.parentId);
        if (!current) {
          if (current === null) this.withheld.add('missing parent');
          return;
        }
      } else {
        const entry =
          current.layer === 'ui'
            ? current
            : (path.find((s) => s.feature) ?? (current.kind === 2 ? current : null));
        if (!entry) {
          this.withheld.add('no recorded entry');
          return;
        }
        const n = path.indexOf(entry) + 1;
        return { entry, path: path.slice(0, n).reverse(), steps: steps.slice(0, n - 1).reverse() };
      }
    }
  }
}
function stronger(a, b) {
  if (!b) return true;
  const strong = (x) => (x.verification === 'workspace-at-ingest' ? 0 : 1);
  return (
    strong(a) > strong(b) ||
    (strong(a) === strong(b) &&
      (a.nodes.length < b.nodes.length ||
        (a.nodes.length === b.nodes.length && byText(key(a.nodes.at(-1)), key(b.nodes.at(-1))) < 0)))
  );
}
function gather(store, sites) {
  const graph = new ObservationGraph(store),
    byAction = new Map();
  const outcomes = new RecordedOutcomes(graph.limited, label, graph.withheld);
  function* observations(index, site, side) {
    const ref = site[side];
    for (const row of graph.observations.sample(ref.file ?? site.file, ref))
      yield { index, site, side, row };
  }
  const streams = [];
  for (const [index, site] of sites.entries())
    for (const side of ['current', 'after', 'before']) {
      if (site[side]) streams.push(observations(index, site, side));
    }
  for (const { index, site, side, row } of interleave(streams)) {
    const s = { ...JSON.parse(row.record), capture: row.capture },
      src = s.source;
    if (!accepted.has(src?.verification)) continue;
    const found = graph.path(s);
    if (!found) continue;
    const { entry, path: nodes, steps } = found,
      id = key(entry);
    outcomes.observe(index, site, side, found);
    let action = byAction.get(id);
    if (!action) {
      const workflow = graph.workflow(entry);
      action = {
        traceId: entry.traceId,
        rootSpanId: entry.spanId,
        label: label(workflow?.label || entry.controlLabel || entry.feature || entry.name),
        ...(entry.feature && { feature: label(entry.feature) }),
        ...(workflow && { workflow }),
        start: entry.start,
        paths: new Map(),
      };
      byAction.set(id, action);
    }
    const k = index + '/' + side;
    const witness = {
      site: index,
      side,
      line: src.line,
      ...(src.column && { column: src.column }),
      verification: src.verification,
      nodes,
      steps,
    };
    if (stronger(witness, action.paths.get(k))) action.paths.set(k, witness);
  }
  const operations = [],
    ids = new Map();
  const intern = (s) => {
    const id = key(s);
    if (!ids.has(id)) {
      ids.set(id, operations.length);
      operations.push(operation(s));
    }
    return ids.get(id);
  };
  const sampled = [...byAction.values()].map((a) => ({ ...a, paths: [...a.paths.values()] }));
  const strength = (a) =>
    new Set(a.paths.filter((p) => p.verification !== 'workspace-at-ingest').map((p) => p.site)).size;
  const strengths = new Map(sampled.map((a) => [a, strength(a)]));
  sampled.sort(
    (a, b) =>
      strengths.get(b) - strengths.get(a) ||
      Number(!!b.workflow) - Number(!!a.workflow) ||
      byText(b.start.padStart(20, '0'), a.start.padStart(20, '0')) ||
      byText(a.traceId + '/' + a.rootSpanId, b.traceId + '/' + b.rootSpanId),
  );
  const { checks, covered, reviewed, directReviewed, limited } = chooseChecks(sampled, sites.length);
  if (limited) graph.limited.add('check planning candidates');
  if (sampled.length > maxActions) graph.limited.add('recorded actions');
  const comparisons = outcomes.comparisons();
  const fileExamples = [];
  const fileWitnesses = function* (index) {
    const seen = new Set();
    for (const action of sampled) {
      const p = action.paths.find((p) => p.site === index && p.side === 'current');
      if (!p) continue;
      const hit = p.nodes.at(-1);
      const signature = JSON.stringify([action.label, p.line, p.column, hit.service, hit.name]);
      if (seen.has(signature)) continue;
      seen.add(signature);
      yield {
        site: index,
        label: action.label,
        traceId: action.traceId,
        rootSpanId: action.rootSpanId,
        hitTraceId: hit.traceId,
        spanId: hit.spanId,
        operation: label(hit.name),
        line: p.line,
        ...(p.column && { column: p.column }),
      };
    }
  };
  for (const example of interleave(
    sites.flatMap((s, i) => (s.scope === 'file' ? [fileWitnesses(i)] : [])),
  )) {
    if (fileExamples.length === 8) {
      graph.limited.add('displayed file examples');
      break;
    }
    fileExamples.push(example);
  }
  // Retain every proposed check and file example, plus representatives on each
  // revision. Only materialize operation objects for actions we actually show.
  const display = new Set();
  const idOf = (a) => a.traceId + '/' + a.rootSpanId;
  for (const item of [...checks, ...fileExamples]) display.add(idOf(item));
  for (const [i, site] of sites.entries())
    for (const side of ['after', 'current', 'before']) {
      if (!site[side]) continue;
      const a = sampled.find((a) => a.paths.some((p) => p.site === i && p.side === side));
      if (a && display.size < maxActions) display.add(idOf(a));
    }
  for (const a of sampled) {
    if (display.size >= maxActions) break;
    display.add(idOf(a));
  }
  const actions = sampled
    .filter((a) => display.has(idOf(a)))
    .map((a) => ({ ...a, paths: a.paths.map((p) => ({ ...p, nodes: p.nodes.map(intern) })) }));
  const observed = new Set(sampled.flatMap((a) => a.paths.map((p) => p.site)));
  const witnessedOn = (side) =>
    new Set(sampled.flatMap((a) => a.paths.filter((p) => p.side === side).map((p) => p.site)));
  const before = witnessedOn('before'),
    after = witnessedOn('after'),
    current = witnessedOn('current');
  return {
    sites,
    actions,
    operations,
    checks,
    comparisons,
    ...(fileExamples.length && { fileExamples }),
    coverage: {
      sampledActions: sampled.length,
      recommendedRevision: { reviewed, direct: directReviewed },
      matchedBySide: { before: before.size, after: after.size, current: current.size },
      earlierOnly: [...before].filter((i) => !after.has(i) && !current.has(i)).length,
      total: sites.length,
      covered: covered.length,
      witnessed: observed.size,
      withoutWitness: sites.map((_, i) => i).filter((i) => !observed.has(i)),
      limitedBy: [...graph.limited].sort(),
      withheld: [...graph.withheld].sort(),
    },
  };
}
export function sourceEvidence(store, sites) {
  if (!Array.isArray(sites) || sites.length > maxSites)
    throw new InputError('Too many source locations.');
  return store.readSnapshot(() => gather(store, sites));
}
export function explainSource(store, { file, line, column, sourceHash }) {
  const relative = store.sources.relative(file);
  if (!relative) throw new InputError('Choose a project source path.');
  const hash = sourceHash ?? store.sources.load(relative)?.hash;
  if (!hash)
    throw new InputError('The source revision is unavailable. Supply its captured SHA-256 digest.');
  return sourceEvidence(store, [
    {
      file: relative,
      current: { hash, first: line, last: line, ...(column && { columns: [[column, column + 1]] }) },
    },
  ]);
}
