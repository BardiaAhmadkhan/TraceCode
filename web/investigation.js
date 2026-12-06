import { el, ms } from './dom.js';

const labels = {
  terminal_error: 'Terminal error',
  latency_increase: 'Slower operation',
  overlap_loss: 'Less overlap between calls',
  call_count_increase: 'More calls',
  unseen_path: 'Previously unseen path',
  absent_path: 'Previously present path',
};
function link(anchor, label, view) {
  const a = el('a', '', label),
    params = new URLSearchParams({ trace: anchor.traceId, span: anchor.spanId });
  if (view) params.set('view', view);
  a.href = '#' + params.toString();
  return a;
}
function explanation(kind, e) {
  if (kind === 'terminal_error') {
    const count = e.occurrences === 1 ? 'One error span' : e.occurrences + ' error spans';
    const local = count + ' on this path had no recorded failing descendant.';
    return e.referenceRuns
      ? local +
          ' This terminal error appeared in ' +
          e.priorTerminalErrorRuns +
          ' of ' +
          e.referenceRuns +
          ' earlier matching runs.'
      : local;
  }
  if (kind === 'overlap_loss') {
    const [lo, hi] = e.spacingEffectMs;
    const effect = Math.abs(hi - lo) < 0.005 ? ms(lo) : ms(lo) + ' to ' + ms(hi);
    return (
      'The same ' +
      e.calls +
      ' calls took up more of this window. The enclosing operation went from ' +
      ms(e.baseline.elapsedMs) +
      ' to ' +
      ms(e.observed.elapsedMs) +
      '. Holding call lengths fixed in the timing replay, changed starts account for ' +
      effect +
      ' of child coverage. ' +
      e.supportingRuns +
      ' of ' +
      e.samples +
      ' earlier runs support this pattern.'
    );
  }
  if (kind === 'latency_increase') {
    let subject =
      e.calls === 1
        ? 'This call took '
        : e.metric === 'maximum'
          ? 'The slowest of ' + e.calls + ' calls took '
          : 'Median time across ' + e.calls + ' calls was ';
    if (e.quantity === 'time-outside-recorded-direct-children-ms')
      subject =
        e.calls === 1
          ? 'Time outside its recorded children was '
          : e.metric === 'maximum'
            ? 'The largest time outside recorded children was '
            : 'Median time outside recorded children was ';
    return (
      subject +
      ms(e.observed) +
      '. The reference median was ' +
      ms(e.median) +
      ' across ' +
      e.samples +
      ' earlier runs.'
    );
  }
  if (kind === 'call_count_increase')
    return (
      e.observed +
      ' calls in this execution. The reference median was ' +
      e.median +
      ' across ' +
      e.samples +
      ' runs containing this path.'
    );
  if (kind === 'unseen_path')
    return (
      'Seen in this execution and absent from all ' + e.referenceRuns + ' earlier matching captures.'
    );
  return (
    'Recorded in all ' + e.referenceRuns + ' earlier matching captures and absent from this execution.'
  );
}

export function findingsView(report) {
  const section = el('section', 'investigation'),
    head = el('h3', '', 'Trace findings');
  const history = report.history,
    n = history.referenceRuns;
  let description = n + ' earlier matching ' + (n === 1 ? 'execution' : 'executions') + '.';
  if (history.basis === 'verified-control')
    description += ' Matched by control label and verified source position.';
  if (history.stop === 'incomplete-target')
    description = 'Parent evidence is incomplete. Historical comparisons are withheld.';
  else if (history.stop === 'unnamed-target')
    description =
      'Historical comparison needs a named feature or a control with a verified source position.';
  else if (history.stop === 'span-cap-target')
    description =
      'This capture reached the configured span limit. Historical comparisons are withheld.';
  else if (n < history.minimumForPatterns)
    description +=
      ' Timing, call-count and path-change signals require ' + history.minimumForPatterns + '.';
  if (['span-limit', 'scan-limit'].includes(history.stop))
    description += ' The history search reached its work limit.';
  section.append(head, el('p', 'fine', description));
  if (report.findings.length) {
    const list = el('ol', 'finding-list');
    for (const f of report.findings) {
      const item = el('li'),
        title = el('strong', '', f.operation);
      const label = el('span', 'finding-kind', labels[f.kind]);
      item.append(label, title, el('p', '', explanation(f.kind, f.evidence)));
      const e = f.evidence;
      if (e.pair)
        item.append(
          el(
            'p',
            'fine',
            e.pair.calls.map((c) => c.name).join(' and ') +
              ' overlapped for ' +
              ms(e.pair.beforeMs) +
              ' in the earlier capture and ' +
              ms(e.pair.observedMs) +
              ' here.',
          ),
        );
      if (e.visibility?.state === 'fully-overlapped')
        item.append(
          el(
            'p',
            'fine',
            (e.visibility.population === 'all-route-calls'
              ? 'All of these calls overlapped other recorded work throughout their windows in '
              : 'Other recorded work overlapped this entire operation in ') +
              e.visibility.scope +
              '.',
          ),
        );
      if (e.visibility?.state === 'exposed-in-slower-window')
        item.append(
          el(
            'p',
            'fine',
            'More of this interval was outside competing recorded branches in ' +
              e.visibility.scope +
              ', which also took longer.',
          ),
        );
      const links = el('div', 'finding-links');
      links.append(
        link(
          f.anchor,
          f.anchor.traceId === report.traceId ? 'Inspect operation' : 'Inspect earlier capture',
        ),
        link(f.anchor, 'Focused agent context', 'context'),
      );
      if (e.baselineSpanId)
        links.append(
          link({ traceId: e.baselineTraceId, spanId: e.baselineSpanId }, 'Inspect timing baseline'),
        );
      item.append(links);
      list.append(item);
    }
    section.append(list);
  } else
    section.append(
      el(
        'p',
        '',
        n >= history.minimumForPatterns
          ? 'No terminal error or historical change met the reporting rules.'
          : 'No terminal error was recorded.',
      ),
    );
  const clocks = report.timing.replayCoverage;
  if (n >= history.minimumForPatterns && clocks?.missingInstance && !clocks.uniqueLayouts)
    section.append(
      el(
        'p',
        'fine',
        'Overlap replay needs a service instance identifier on the parent and its direct calls.',
      ),
    );
  if (report.coverage.scheduleReplayLimited)
    section.append(el('p', 'fine', 'Some timing comparisons exceeded the replay work limit.'));
  if (report.omittedFindings)
    section.append(
      el('p', 'fine', report.omittedFindings + ' additional findings are outside the report limit.'),
    );
  if (report.timing.leaders.length) {
    const details = el('details', 'compared-versions'),
      summary = el('summary', '', 'Time outside recorded child spans');
    const list = el('ol', 'timing-leads');
    for (const s of report.timing.leaders) {
      const item = el('li');
      item.append(
        link({ traceId: report.traceId, spanId: s.spanId }, s.operation),
        el('code', '', ms(s.uncoveredMs)),
      );
      list.append(item);
    }
    details.append(
      summary,
      list,
      el(
        'p',
        'fine',
        'Reported wall time after merging overlapping direct children. Uninstrumented work can be included.',
      ),
    );
    section.append(details);
  }
  return section;
}
