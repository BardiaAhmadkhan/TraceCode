import { el } from './dom.js';

function recording(origin, trace, span, word) {
  if (!origin) return el('span', '', word);
  const link = el('a', '', word);
  link.href = origin + '/#trace=' + encodeURIComponent(trace) + '&span=' + encodeURIComponent(span);
  if (new URL(origin).origin !== location.origin) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  return link;
}
const sideName = { before: 'Earlier source', after: 'Resulting source', current: 'Selected source' };
const httpMeanings = {
  200: 'Request succeeded',
  201: 'Created',
  204: 'Completed without a response body',
  401: 'Authentication required',
  403: 'Access denied',
  404: 'Not found',
  408: 'Request timed out',
  409: 'Conflict',
  429: 'Too many requests',
  500: 'Server error',
  502: 'Bad gateway',
  503: 'Service unavailable',
  504: 'Gateway timed out',
};
function differences(report, origin) {
  const section = el('section', 'connection-outcomes');
  section.setAttribute('aria-label', 'Observed outcomes');
  section.append(
    el('h5', '', 'Observed outcomes'),
    el(
      'p',
      'subtle',
      'These recordings reached the same control and operation. Their inputs may differ.',
    ),
  );
  for (const pair of report.comparisons) {
    const item = el('div', 'connection-comparison'),
      label = el('strong', '', pair.action + ' · ' + pair.operation),
      sides = el('dl', 'connection-sides');
    item.append(label, sides);
    for (const [key, title] of [
      ['before', 'Earlier code'],
      ['after', 'Resulting code'],
    ]) {
      const side = pair[key],
        values = el('dd');
      for (const [i, e] of side.examples.entries()) {
        if (i) values.append(document.createTextNode(', '));
        const status =
          pair.metric === 'http'
            ? 'HTTP ' + e.value
            : e.value === 'ok'
              ? 'Reported OK'
              : 'Reported error';
        const description = pair.metric === 'http' && httpMeanings[e.value];
        const link = recording(
          origin,
          e.traceId,
          e.spanId,
          description ? description + ' · ' + status : status,
        );
        link.setAttribute(
          'aria-label',
          title +
            ' · ' +
            status +
            ' · ' +
            (report.sites[pair.site][key].file ?? report.sites[pair.site].file) +
            ':' +
            e.line +
            (description ? ' · ' + description : ''),
        );
        values.append(link);
      }
      if (side.distinct > side.examples.length)
        values.append(
          document.createTextNode(' and ' + (side.distinct - side.examples.length) + ' more'),
        );
      const col = el('div');
      col.append(
        el('dt', '', title),
        values,
        el('dd', 'subtle', side.runs + (side.runs === 1 ? ' recorded action' : ' recorded actions')),
      );
      sides.append(col);
    }
    section.append(item);
  }
  return section;
}
export function evidencePaths(report, origin, { title = 'Recorded checks', showEmpty = false } = {}) {
  if (
    !report ||
    (!showEmpty &&
      !report.checks?.length &&
      !report.findings?.length &&
      !report.declarations?.length &&
      !report.sites?.some((s) => s.scope === 'file'))
  )
    return null;
  const box = el('section', 'source-connections');
  box.setAttribute('aria-label', title);
  box.append(el('h4', '', title));
  if (report.unavailable) {
    box.append(
      el('p', 'subtle', 'The recordings could not be checked. Reopen this view to try again.'),
    );
    return box;
  }
  const { coverage, sites } = report;
  if (!coverage.total && !report.findings?.length && !report.declarations?.length) {
    box.append(
      el('p', 'subtle', 'This comparison has no eligible source positions to match with recordings.'),
    );
    return box;
  }
  const fileCount = sites.filter((s) => s.scope === 'file').length;
  if (report.checks.length) {
    box.append(
      el(
        'p',
        'subtle',
        coverage.total === 1
          ? 'Repeat the recorded action to check the result.'
          : 'These actions reached ' +
              coverage.covered +
              ' of ' +
              coverage.total +
              (fileCount === coverage.total
                ? ' selected files.'
                : fileCount
                  ? ' selected files and positions.'
                  : ' source locations.') +
              ' Repeat them to check the result.',
      ),
    );
    if (report.context?.left && coverage.recommendedRevision?.reviewed) {
      const n = coverage.recommendedRevision.reviewed;
      box.append(
        el(
          'small',
          'subtle',
          n +
            (n === 1 ? ' location in these checks matches' : ' locations in these checks match') +
            ' the resulting source.',
        ),
      );
    }
    if (coverage.earlierOnly)
      box.append(
        el(
          'small',
          'subtle',
          coverage.earlierOnly === coverage.total
            ? 'The recordings match the code from before the change.'
            : coverage.earlierOnly + ' locations match only the earlier code.',
        ),
      );
    for (const check of report.checks) {
      const action = report.actions.find(
        (a) => a.traceId === check.traceId && a.rootSpanId === check.rootSpanId,
      );
      const details = el('details', 'connection-check'),
        summary = el('summary');
      summary.append(el('strong', '', check.label));
      if (check.workflow)
        summary.append(el('small', '', 'Saved workflow · step ' + check.workflow.step));
      details.append(summary);
      const proofs = el('ul');
      for (const p of action.paths) {
        const site = sites[p.site],
          ref = site[p.side],
          path = p.nodes.map((i) => report.operations[i]),
          hit = path.at(-1);
        const item = el('li'),
          evidence =
            p.verification === 'runtime-hash'
              ? 'runtime digest'
              : p.verification === 'map-content'
                ? 'source map contents'
                : 'checkout at capture';
        const where = (ref.file ?? site.file) + ':' + p.line + (p.column ? ':' + p.column : '');
        item.append(
          recording(origin, hit.traceId, hit.spanId, where),
          el(
            'small',
            '',
            sideName[p.side] +
              ' · ' +
              evidence +
              (site.attribution === 'mixed'
                ? ' · includes other edits'
                : site.attribution === 'observed'
                  ? ' · edit author unverified'
                  : ''),
          ),
        );
        const chain = path.map(
          (s, i) =>
            (i && p.steps[i - 1] === 'delivery' ? 'linked delivery · ' : '') +
            s.name +
            (s.httpStatus ? ' · HTTP ' + s.httpStatus : ''),
        );
        item.append(el('span', 'connection-path', chain.join(' → ')));
        proofs.append(item);
      }
      details.append(
        proofs,
        recording(origin, check.traceId, check.rootSpanId, 'Open recorded action'),
      );
      box.append(details);
    }
    if (report.actions.length > report.checks.length) {
      const extra = el('details', 'connection-others');
      extra.append(
        el(
          'summary',
          '',
          'Other matching recordings (' + (report.actions.length - report.checks.length) + ')',
        ),
      );
      const list = el('ul');
      for (const a of report.actions.filter(
        (a) => !report.checks.some((c) => c.traceId === a.traceId && c.rootSpanId === a.rootSpanId),
      )) {
        const li = el('li');
        li.append(recording(origin, a.traceId, a.rootSpanId, a.label));
        list.append(li);
      }
      extra.append(list);
      box.append(extra);
    }
  } else
    box.append(
      el(
        'p',
        'subtle',
        'No retained action could be connected to these source positions. Record the feature to collect evidence.',
      ),
    );
  if (report.comparisons?.length) box.append(differences(report, origin));
  if (report.fileExamples?.length) {
    const uses = el('details', 'connection-others');
    uses.append(el('summary', '', 'Recorded uses of selected files'));
    const list = el('ul');
    for (const sample of report.fileExamples) {
      const li = el('li');
      li.append(
        recording(
          origin,
          sample.hitTraceId,
          sample.spanId,
          sample.label + ' · ' + sites[sample.site].file + ':' + sample.line,
        ),
        document.createTextNode(' · ' + sample.operation),
      );
      list.append(li);
    }
    uses.append(list);
    box.append(uses);
  }
  for (const d of report.declarations ?? [])
    box.append(
      el(
        'p',
        'connection-note',
        'Open project ' +
          d.kind +
          ' · ' +
          d.label +
          (d.related?.length ? ' · related to ' + d.related.join(', ') : ''),
      ),
    );
  for (const f of report.findings ?? [])
    box.append(
      el(
        'p',
        'connection-note',
        'Local security check · ' + f.title + ' · ' + sites[f.site].file + ':' + f.line,
      ),
    );
  if (coverage.sampledActions > report.actions.length)
    box.append(
      el(
        'p',
        'subtle',
        'Showing ' + report.actions.length + ' of ' + coverage.sampledActions + ' matched recordings.',
      ),
    );
  if (coverage.limitedBy.includes('check planning candidates'))
    box.append(
      el('p', 'subtle', 'More combinations of checks are possible than the planner could compare.'),
    );
  if (
    coverage.limitedBy.some((reason) => !(coverage.sampledActions && reason === 'recorded actions')) ||
    report.context?.omittedFiles ||
    report.context?.omittedSites
  )
    box.append(el('p', 'subtle', 'The available evidence is shown in part.'));
  if (coverage.withheld.length)
    box.append(el('small', 'subtle', 'Incomplete or shared execution paths were withheld.'));
  return box;
}
