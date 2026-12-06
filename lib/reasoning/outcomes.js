const direct = (source) =>
  source?.verification === 'runtime-hash' || source?.verification === 'map-content';
const address = (s) => [s.file, s.captureHash, s.line, s.column];
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function measures(span) {
  const values = [];
  if (Number.isInteger(span.httpStatus)) values.push({ metric: 'http', value: span.httpStatus });
  if (span.status === 'ok' || span.status === 'error')
    values.push({ metric: 'status', value: span.status });
  return values;
}
// Compare explicitly reported outcomes at a single changed position. Names or
// timestamps alone cannot establish that two observations belong together.
export class RecordedOutcomes {
  constructor(limited, display, withheld) {
    this.withheld = withheld;
    this.groups = new Map();
    this.limited = limited;
    this.display = display;
  }
  observe(index, site, side, found) {
    if (side !== 'before' && side !== 'after') return;
    const { before, after } = site;
    if (
      !before ||
      !after ||
      before.hash === after.hash ||
      before.first !== before.last ||
      after.first !== after.last ||
      (before.file ?? site.file) !== (after.file ?? site.file)
    )
      return;
    const { entry, path, steps } = found,
      hit = path.at(-1);
    if (
      entry === hit ||
      entry.layer !== 'ui' ||
      entry.parentId ||
      !entry.controlLabel ||
      !direct(entry.source) ||
      !entry.source.column ||
      !direct(hit.source) ||
      !hit.source.column
    )
      return;
    const values = measures(hit);
    if (!values.length) return;
    const route = path.map((s, i) => [
      s.service,
      s.layer,
      s.kind,
      s.name,
      s.feature,
      s.operation,
      s.database,
      steps[i],
      i === path.length - 1 ? s.source.column : direct(s.source) ? address(s.source) : null,
    ]);
    for (const data of values) {
      const id = JSON.stringify([index, entry.controlLabel, route, data.metric]);
      let group = this.groups.get(id);
      if (!group) {
        if (this.groups.size >= 96) {
          this.limited.add('outcome groups');
          continue;
        }
        group = {
          site: index,
          action: this.display(entry.controlLabel),
          operation: this.display(hit.name),
          metric: data.metric,
          before: new Map(),
          after: new Map(),
        };
        this.groups.set(id, group);
      }
      group[side].set(hit.traceId + '/' + hit.spanId, {
        value: data.value,
        traceId: hit.traceId,
        spanId: hit.spanId,
        actionTrace: entry.traceId,
        rootSpanId: entry.spanId,
        line: hit.source.line,
        column: hit.source.column,
      });
    }
  }
  comparisons() {
    const out = [];
    const summarize = (events) => {
      const examples = new Map();
      for (const e of events) if (!examples.has(e.value)) examples.set(e.value, e);
      const sorted = [...examples.values()].sort((a, b) =>
        typeof a.value === 'number' ? a.value - b.value : compareText(a.value, b.value),
      );
      return {
        value: sorted.length === 1 ? sorted[0].value : 'mixed',
        distinct: sorted.length,
        observations: events.length,
        runs: new Set(events.map((e) => e.actionTrace + '/' + e.rootSpanId)).size,
        examples: sorted.slice(0, 3),
      };
    };
    for (const group of this.groups.values()) {
      if (!group.before.size || !group.after.size) continue;
      const early = [...group.before.values()],
        late = [...group.after.values()];
      const earlierRoots = new Set(early.map((e) => e.actionTrace)),
        laterRoots = new Set(late.map((e) => e.actionTrace));
      const a = early.filter((e) => !laterRoots.has(e.actionTrace)),
        b = late.filter((e) => !earlierRoots.has(e.actionTrace));
      if (a.length !== early.length || b.length !== late.length)
        this.withheld?.add('shared execution across revisions');
      if (!a.length || !b.length) continue;
      const before = summarize(a),
        after = summarize(b);
      if (before.distinct === 1 && after.distinct === 1 && before.value === after.value) continue;
      out.push({
        site: group.site,
        action: group.action,
        operation: group.operation,
        metric: group.metric,
        before,
        after,
      });
    }
    out.sort(
      (a, b) =>
        a.site - b.site ||
        compareText(a.action, b.action) ||
        compareText(a.operation, b.operation) ||
        compareText(a.metric, b.metric) ||
        compareText(a.before.examples[0].traceId, b.before.examples[0].traceId),
    );
    if (out.length > 4) this.limited.add('displayed outcome comparisons');
    return out.slice(0, 4);
  }
}
