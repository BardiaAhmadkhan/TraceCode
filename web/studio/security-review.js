import { button, el } from '/dom.js';
const evidenceNotes = {
  migration:
    'This comparison appears to verify an existing legacy record. Confirm that a successful login upgrades its verifier.',
  binding:
    'A project module shares the imported library name. Check which implementation the application uses.',
  'test-context':
    'This location appears in test or fixture code. Check whether it can issue live credentials.',
  conditional: 'This value reaches the operation on one of the paths TraceCode could follow.',
  stdout: 'Check where this program’s standard output is collected.',
  partial: 'TraceCode could inspect only part of this source.',
};
function locationOf(r) {
  if (r.rule === 'tracked-config') return 'Git index · contents private';
  const labels = ['Line ' + r.line],
    origin = {
      'credential-log': 'Credential read',
      'password-digest': 'Password read',
      'predictable-token': 'Value generated',
    };
  if (r.sourceLine && r.sourceLine !== r.line)
    labels.push((origin[r.rule] ?? 'Input') + ' on line ' + r.sourceLine);
  if (r.operationLine && r.operationLine !== r.line && r.operationLine !== r.sourceLine)
    labels.push('Digest on line ' + r.operationLine);
  return labels.join(' · ');
}
export function securityReview(call, draft) {
  const dialog = document.querySelector('#source-checks'),
    alert = document.querySelector('#source-check-alert'),
    menu = document.querySelector('#source-check-open'),
    status = document.querySelector('#source-check-status'),
    list = document.querySelector('#source-check-list');
  let project = '',
    summary,
    revision = -1,
    requested = 0;
  function sync(id, report, continuingCapture = false) {
    if (project !== id) {
      requested++;
      if (dialog.open && !continuingCapture) dialog.close();
      project = id;
      revision = -1;
    }
    summary = report;
    alert.hidden = !report?.total && report?.phase !== 'unavailable';
    if (!report?.total && report?.phase === 'unavailable')
      alert.textContent = 'Security check unavailable';
    menu.hidden = !report;
    if (report?.total)
      alert.textContent =
        report.total === 1 ? '1 security finding' : report.total + ' security findings';
    if (dialog.open && revision !== report?.revision) void load();
  }
  async function load() {
    if (!project || !summary) return;
    const seq = ++requested;
    revision = summary.revision;
    try {
      const report = await call('securityReport', { project });
      if (seq !== requested || !dialog.open) return;
      const { phase, checked = 0, skipped = 0, limited, partial = 0, total = 0, items = [] } = report;
      const coverage = [checked + ' source ' + (checked === 1 ? 'file checked' : 'files checked')];
      if (skipped) coverage.push(skipped + ' oversized or unreadable');
      if (partial) coverage.push(partial + ' with limited code analysis');
      if (report.tracking === 'partial') coverage.push('Git tracking coverage is incomplete');
      if (limited) coverage.push('some folders or files could not be checked');
      status.textContent =
        phase === 'unavailable'
          ? 'Live checking is unavailable.'
          : phase === 'checking'
            ? 'Checking the open folder…'
            : coverage.join(' · ') + '.';
      const active = document.activeElement?.dataset.finding;
      list.replaceChildren();
      if (!items.length && phase === 'watching')
        list.append(el('p', 'check-empty', 'No findings in the source checked so far.'));
      for (const group of Map.groupBy(items, (x) => x.file).values()) {
        const section = el('section', 'check-file');
        section.append(el('h3', '', group[0].file));
        for (const r of group) {
          const row = el('div', 'check-row'),
            body = el('div'),
            location = locationOf(r);
          body.append(
            el('span', 'check-location', location),
            el('h4', '', r.title),
            el('p', '', r.fix),
          );
          if (evidenceNotes[r.reason]) body.append(el('p', 'subtle', evidenceNotes[r.reason]));
          const add = button(
            'Add to draft',
            () => {
              dialog.close();
              draft(r);
            },
            'quiet',
          );
          add.dataset.finding = JSON.stringify([r.file, r.line, r.rule]);
          row.append(body, add);
          section.append(row);
        }
        list.append(section);
      }
      if (total > items.length)
        list.append(el('p', 'subtle', 'Showing ' + items.length + ' of ' + total + ' findings.'));
      if (active)
        for (const b of list.querySelectorAll('button'))
          if (b.dataset.finding === active) {
            b.focus({ preventScroll: true });
            break;
          }
    } catch {
      if (seq === requested && dialog.open)
        status.textContent = 'The local review is temporarily unavailable.';
    }
  }
  function open() {
    if (!summary || !project) return;
    if (document.querySelector('#run-details').open) document.querySelector('#run-details').close();
    dialog.showModal();
    status.textContent = 'Reading local checks…';
    void load();
  }
  alert.onclick = menu.onclick = open;
  document.querySelector('#source-check-close').onclick = () => dialog.close();
  dialog.onclose = () => {
    if (dialog.open) return;
    requested++;
    list.replaceChildren();
  };
  return sync;
}
