export const timingWords =
  /\b(?:slow(?:er|est|ly|down|downs)?|faster|speed\s*up|latency|performance|bottleneck|seriali[sz](?:ed|ation)|in parallel|concurren(?:t|cy)|lags?|laggy|lagging|taking longer|takes (?:too|so) long|takes forever|taking forever)\b/i;
const clean = (s) =>
  String(s)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
    .slice(0, 130);
const ms = (n) => Number(n.toFixed(2)) + ' ms';
const interval = ([lo, hi]) => (Math.abs(hi - lo) < 0.005 ? ms(lo) : ms(lo) + ' to ' + ms(hi));

export async function performanceEvidence(project, basis, scopes, isCurrent) {
  const findings = [],
    coverage = [];
  const archive = project.archive;
  const read =
    archive.readQuery ??
    (async (name, args) => (await import('../queries.js')).query(name, archive.store, args));
  const seeds = [basis, ...(basis.members ?? [])].flatMap((b) => b.seeds);
  const windows = new Map();
  for (const [traceId, items] of scopes)
    for (const scope of items) windows.set(traceId + '/' + scope.root, { traceId, scope });
  const seen = new Set();
  for (const { traceId, scope } of [...windows.values()].slice(0, 4)) {
    if (!isCurrent()) return;
    const args = { traceId, timingSpanId: scope.root },
      report = await read('investigate_trace', args);
    coverage.push({
      traceId,
      references: report.history.referenceRuns,
      basis: report.history.basis,
      clocks: report.timing.replayCoverage,
      limited: !!report.coverage.scheduleReplayLimited,
    });
    const selected = report.findings.filter(
      (f) =>
        f.anchor.traceId === traceId &&
        scope.ids.has(f.anchor.spanId) &&
        (f.kind !== 'overlap_loss' || scope.complete.has(f.anchor.spanId)) &&
        (f.kind === 'overlap_loss' ||
          (f.kind === 'latency_increase' &&
            ['exposed-in-slower-window', 'fully-overlapped'].includes(f.evidence.visibility?.state))),
    );
    for (const f of selected.slice(0, 2)) {
      const address = traceId + '/' + f.anchor.spanId + '/' + f.kind;
      if (seen.has(address)) continue;
      seen.add(address);
      const e = f.evidence;
      const item = {
        kind: f.kind,
        traceId,
        spanId: f.anchor.spanId,
        name: clean(f.operation),
        references: e.samples,
      };
      if (f.kind === 'overlap_loss') {
        Object.assign(item, {
          before: e.baseline.elapsedMs,
          after: e.observed.elapsedMs,
          spacing: e.spacingEffectMs,
          matching: e.matching,
          gapChange: e.uncoveredChangeMs,
          durationEffect: e.durationEffectMs,
          supported: e.supportingRuns,
          baseline: { traceId: e.baselineTraceId, spanId: e.baselineSpanId },
          ...(e.pair && {
            pair: {
              names: e.pair.calls.map((c) => clean(c.name)),
              before: e.pair.beforeMs,
              after: e.pair.observedMs,
            },
          }),
        });
      } else
        Object.assign(item, {
          before: e.median,
          after: e.observed,
          scope: clean(e.visibility.scope),
          visibility: e.visibility.state,
          metric: e.metric,
          calls: e.calls,
          exposed: e.visibility.exposedMs,
          typical: e.visibility.typicalExposedMs,
        });
      const participants = new Set(e.pair?.calls.map((c) => c.spanId) ?? []);
      for (const seed of seeds) {
        if (seed.trace !== traceId || seed.linkedTrace) continue;
        if (seed.spanId === item.spanId) {
          if (item.visibility !== 'fully-overlapped') seed.tier = Math.min(seed.tier ?? 5, 1);
          seed.reason =
            'Measured performance change · ' +
            (f.kind === 'overlap_loss'
              ? 'coordinating operation'
              : item.visibility === 'fully-overlapped'
                ? 'overlapped operation'
                : 'exposed operation');
          item.source = { file: seed.file, line: seed.anchor };
        } else if (participants.has(seed.spanId)) seed.tier = Math.min(seed.tier ?? 5, 3);
      }
      findings.push(item);
    }
  }
  return { findings, coverage, omittedSteps: Math.max(0, windows.size - coverage.length) };
}

export function performanceLines(performance) {
  if (!performance) return [];
  const lines = [],
    active = performance.findings.slice(0, 4);
  for (const item of active) {
    const name = item.name + (item.source ? ' · ' + item.source.file + ':' + item.source.line : '');
    const measured =
      item.calls > 1
        ? (item.metric === 'maximum' ? 'maximum' : 'median') + ' of ' + item.calls + ' calls · '
        : '';
    if (item.kind === 'overlap_loss') {
      lines.push(
        'Less overlap in ' +
          name +
          ' · ' +
          ms(item.before) +
          ' before, ' +
          ms(item.after) +
          ' now. ' +
          item.supported +
          ' of ' +
          item.references +
          ' matched runs support the change.',
        'Timing replay · start spacing ' +
          interval(item.spacing) +
          ' · call lengths ' +
          interval(item.durationEffect) +
          ' · uncovered time ' +
          ms(item.gapChange) +
          '.',
        'Compared operations · ' +
          item.baseline.traceId +
          '/' +
          item.baseline.spanId +
          ' and ' +
          item.traceId +
          '/' +
          item.spanId,
      );
      if (item.pair)
        lines.push(
          'Recorded overlap · ' +
            item.pair.names.join(' and ') +
            ' · ' +
            ms(item.pair.before) +
            ' before, ' +
            ms(item.pair.after) +
            ' now.',
        );
    } else if (item.visibility === 'fully-overlapped')
      lines.push(
        'Overlapped timing change · ' +
          measured +
          name +
          ' · ' +
          ms(item.after) +
          ' (reference median ' +
          ms(item.before) +
          '). Other recorded work overlapped the entire interval in ' +
          item.scope +
          '.',
      );
    else
      lines.push(
        'Timing change · ' +
          measured +
          name +
          ' · ' +
          ms(item.after) +
          ' (reference median ' +
          ms(item.before) +
          '). In ' +
          item.scope +
          ', ' +
          ms(item.exposed) +
          (item.calls > 1 ? ' across these calls' : '') +
          ' was outside other recorded branches (reference median ' +
          ms(item.typical) +
          ').',
      );
  }
  if (active.length)
    lines.push(
      'These measurements describe recorded intervals. Verifying waits or dependencies requires inspecting the coordinating code.',
    );
  else if (performance.coverage.length)
    lines.push(
      performance.coverage.every((c) => c.references < 7)
        ? 'Historical timing needs seven comparable earlier recordings.'
        : performance.coverage.every((c) => !c.clocks.uniqueLayouts && c.clocks.missingInstance > 0)
          ? 'Overlap replay needs parent and child timestamps from the same identified service instance.'
          : 'The selected operations have no supported overlap loss or exposed timing increase.',
    );
  if (performance.omittedSteps || performance.coverage.some((c) => c.limited))
    lines.push('Historical timing coverage was limited for this request.');
  const compact = [];
  let used = 0,
    shortened = false;
  for (const line of lines) {
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    if (used + bytes > 2250) {
      shortened = true;
      continue;
    }
    compact.push(line);
    used += bytes;
  }
  if (shortened) compact.push('More timing detail is available in the trace investigation.');
  return compact;
}
