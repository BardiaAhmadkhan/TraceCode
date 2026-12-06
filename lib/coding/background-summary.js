const size = (text) => Buffer.byteLength(text, 'utf8');
const address = (s) => s.traceId + '/' + s.spanId;
const priority = (w) => (w.errors ? 0 : w.scope === 'boundary' ? 1 : w.operations ? 2 : 3);

// Shared workers get one description. Each displayed publisher keeps its observed action.
export function backgroundSummary(recordings) {
  const workers = new Map(),
    missing = new Set(),
    limits = new Set();
  for (const r of recordings) {
    for (const step of r.steps ?? [r]) {
      const bg = step.background;
      if (!bg) continue;
      for (const limit of bg.limitedBy) limits.add(limit);
      if (bg.withoutConsumer) missing.add(step.traceId ?? r);
      for (const w of bg.workers) {
        const key = address(w.consumer);
        let item = workers.get(key);
        if (!item) {
          item = { worker: w, inputs: new Map() };
          workers.set(key, item);
        } else if (priority(w) < priority(item.worker)) item.worker = w;
        for (const { producer } of w.inputs)
          item.inputs.set(address(producer), { producer, label: step.label });
      }
    }
  }
  const lines = [],
    ordered = [...workers.values()].sort((a, b) => priority(a.worker) - priority(b.worker));
  let used = 0,
    omitted = 0;
  for (const { worker: w, inputs } of ordered) {
    const c = w.consumer,
      pairs = [...inputs.values()];
    const first = pairs[0];
    const block = [
      'Background worker · ' +
        c.service +
        ' / ' +
        c.name +
        ' · linked to ' +
        first.producer.name +
        ' · trace ' +
        c.traceId +
        ', span ' +
        c.spanId,
      '   Publisher · ' +
        address(first.producer) +
        (first.label ? ' · ' + first.label : '') +
        (pairs.length > 1 ? ' · ' + (pairs.length - 1) + ' other recorded publisher connections' : ''),
    ];
    if (w.scope === 'boundary') block.push('Worker details withheld · ' + w.reasons.join(', ') + '.');
    else if (w.scope === 'already-in-action') block.push('Already included in the recorded action.');
    else if (w.operations) {
      block.push(
        w.operations +
          ' worker operations · ' +
          w.errors +
          ' reporting errors' +
          (w.partial ? ' · partial branch' : ''),
      );
      for (const site of w.failureSites.slice(0, 2))
        block.push(
          'Worker failure · ' +
            site.operation +
            (site.file
              ? ' · ' + site.relation + ' · ' + site.file + ':' + site.line
              : ' · source unavailable'),
        );
    }
    if (size(block.join('\n')) > 2800) {
      // Unusually long source paths still leave an exact, navigable identity for the strongest failure.
      const head = 'Background worker · trace ' + c.traceId + ', span ' + c.spanId;
      const site = w.failureSites?.[0];
      block.splice(
        0,
        block.length,
        head,
        'Publisher · ' + address(first.producer),
        site
          ? 'Worker failure · ' + site.operation + ' · span ' + site.spanId
          : 'See the worker details in the trace archive.',
      );
    }
    const cost = size(block.join('\n')) + 1;
    if (used + cost > 2800) {
      omitted++;
      continue;
    }
    lines.push(...block);
    used += cost;
  }
  if (omitted)
    lines.push(
      omitted + ' more worker summaries are available through the archive query get_linked_execution.',
    );
  if (missing.size)
    lines.push('Some publishing operations have no linked consumer in the retained archive.');
  if (limits.size)
    lines.push('Background evidence is partial · search limit for ' + [...limits].join(', ') + '.');
  return lines;
}
