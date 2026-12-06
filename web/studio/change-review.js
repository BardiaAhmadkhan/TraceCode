import { mediaViewer } from './media-viewer.js';
import { diffCodeLine, editLocationMap } from './edit-map.js';
import { el, button, featureTitle } from '/dom.js';
import { createVersionHistory } from './version-history.js';
const $ = (s) => document.querySelector(s);
const labels = { modified: 'Edited', added: 'Added', deleted: 'Removed', moved: 'Moved' };
const bytes = (n) =>
  n === undefined
    ? '—'
    : n < 1024
      ? n + ' B'
      : n < 1048576
        ? (n / 1024).toFixed(1) + ' KiB'
        : (n / 1048576).toFixed(1) + ' MiB';
function external(title, origin, trace) {
  const a = el('a', 'text-act', title + ' ↗');
  a.href = origin + '/#trace=' + trace;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}
export function createReview(call, replaceCapture, adjust, reviewed) {
  const root = $('#changes'),
    notice = $('#check-note');
  let project,
    run,
    scan,
    selected,
    detail,
    search,
    filter,
    list,
    detailPane,
    overview,
    pageNote,
    previous,
    next,
    more,
    coverage,
    status,
    scanButton,
    listSeq = 0,
    detailSeq = 0,
    check = null,
    checkStamp = '',
    checkSeq = 0,
    scanning = false,
    filterTimer;
  const history = createVersionHistory(
    call,
    () => project,
    adjust,
    reviewed,
    async (r) => {
      await replaceCapture('refreshCapture', {});
      $('#feedback').textContent =
        'Working folder restored to version ' +
        r.restored +
        '. Saved as version ' +
        r.version +
        '. Your previous working files are in version ' +
        r.backup +
        '.';
    },
  );
  let workingFiles;
  function shell() {
    root.replaceChildren();
    const head = el('div', 'review-heading'),
      heading = el('div');
    heading.append(
      el('h2', '', 'Working changes'),
      el('p', 'subtle', 'Compare the working folder with the version you opened.'),
    );
    scanButton = button('Scan again', () => void load(true), 'quiet');
    head.append(heading, scanButton);
    overview = el('p', 'review-counts');
    overview.setAttribute('aria-live', 'polite');
    status = el('p', 'review-status');
    status.setAttribute('role', 'status');
    const split = el('div', 'review-grid'),
      aside = el('section', 'review-index');
    const query = el('label', 'studio-field', 'Find a changed file');
    search = el('input');
    search.type = 'search';
    query.append(search);
    const kind = el('label', 'studio-field', 'Change type');
    filter = el('select');
    filter.append(
      new Option('All changes', 'all'),
      ...Object.entries(labels).map(([v, t]) => new Option(t, v)),
    );
    kind.append(filter);
    const fields = el('div', 'review-fields');
    fields.append(query, kind);
    list = el('div', 'changed-files');
    list.setAttribute('aria-label', 'Changed files');
    pageNote = el('small', 'subtle');
    previous = button('Previous', () => void load(false, Math.max(0, scan.offset - 60)), 'text-act');
    next = button('Next', () => void load(false, scan.offset + 60), 'text-act');
    more = el('div', 'review-pager');
    more.append(previous, pageNote, next);
    coverage = el('div', 'review-coverage');
    aside.append(fields, list, more, coverage);
    detailPane = el('section', 'review-detail');
    detailPane.setAttribute('aria-label', 'File change');
    split.append(aside, detailPane);
    workingFiles = el('details', 'working-files');
    workingFiles.append(
      el('summary', '', 'Inspect current working files'),
      head,
      overview,
      status,
      split,
    );
    workingFiles.ontoggle = () => {
      if (!workingFiles.open)
        for (const v of workingFiles.querySelectorAll('video')) if (!v.paused) v.pause();
      if (workingFiles.open && !scanning) void load(true);
    };
    root.append(history.host, workingFiles);
    search.oninput = () => {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => {
        if (project && !root.hidden) void load(false);
      }, 140);
    };
    filter.onchange = () => void load(false);
  }
  function files() {
    list.replaceChildren();
    for (const f of scan.files) {
      const b = button('', () => void choose(f.file), 'change-file');
      b.dataset.kind = f.kind;
      const name = el('span', 'change-path', f.file),
        kind = el('span', 'change-kind', labels[f.kind]);
      b.append(name, kind);
      b.setAttribute('aria-pressed', String(f.file === selected));
      list.append(b);
    }
    previous.disabled = scan.offset === 0;
    next.disabled = scan.offset + scan.files.length >= scan.matching;
    more.hidden = scan.matching <= 60;
    pageNote.textContent =
      scan.offset + 1 + '–' + (scan.offset + scan.files.length) + ' of ' + scan.matching;
  }
  async function load(fresh = false, offset = 0) {
    if (!project) return;
    const seq = ++listSeq,
      id = project.id;
    detailSeq++;
    scanning = true;
    scanButton.disabled = true;
    status.textContent = fresh ? 'Checking the files on disk…' : '';
    try {
      const result = await call('changes', {
        project: id,
        ...(!fresh && scan ? { id: scan.id } : {}),
        offset,
        search: search.value,
        kind: filter.value,
      });
      if (seq !== listSeq || project?.id !== id) return;
      scan = result;
      root
        .querySelector('.review-grid')
        .classList.toggle(
          'single-change',
          result.total <= 1 &&
            !search.value &&
            filter.value === 'all' &&
            !result.coverage.skipped &&
            !result.coverage.databases,
        );
      status.textContent = '';
      overview.replaceChildren(
        el('strong', '', result.total + ' changed ' + (result.total === 1 ? 'file' : 'files')),
        ...Object.entries(result.total === 1 ? {} : result.counts)
          .filter(([, n]) => n)
          .map(([k, n]) => el('span', '', n + ' ' + labels[k].toLowerCase())),
      );
      coverage.replaceChildren();
      if (result.coverage.databases)
        coverage.append(el('p', 'subtle', 'Database contents are outside this source comparison.'));
      if (result.coverage.skipped) {
        const gaps = el('details');
        gaps.append(
          el('summary', '', result.coverage.skipped + ' scan limitations'),
          ...result.coverage.problems.map((p) =>
            el('p', 'subtle', (p.file ? p.file + ' · ' : '') + p.message),
          ),
        );
        coverage.append(gaps);
      }
      if (!result.files.length) {
        selected = null;
        files();
        detailPane.replaceChildren(
          el(
            'h3',
            '',
            result.total
              ? 'No matching paths'
              : result.coverage.skipped
                ? 'No changes found in the files checked'
                : 'No working changes',
          ),
          el(
            'p',
            'subtle',
            result.total
              ? 'Try another path or change type.'
              : 'Saved edits from your editor or coding assistant will appear here after a scan.',
          ),
        );
        return;
      }
      await choose(result.files.some((f) => f.file === selected) ? selected : result.files[0].file);
    } catch (e) {
      if (seq === listSeq) {
        scan = null;
        selected = null;
        list.replaceChildren();
        overview.textContent = '';
        coverage.replaceChildren();
        more.hidden = true;
        detailPane.replaceChildren();
        status.textContent = e.message;
      }
    } finally {
      if (seq === listSeq) {
        scanning = false;
        scanButton.disabled = false;
      }
    }
  }
  async function choose(file, featureOffset = 0) {
    if (!scan || !project) return;
    const seq = ++detailSeq,
      id = project.id;
    selected = file;
    files();
    detailPane.replaceChildren(el('p', 'subtle', 'Reading the change…'));
    try {
      const d = await call('change', { project: id, id: scan.id, file, featureOffset });
      if (seq !== detailSeq || id !== project?.id) return;
      detail = d;
      drawDetail();
    } catch (e) {
      if (seq === detailSeq)
        detailPane.replaceChildren(el('h3', '', file), el('p', 'review-status', e.message));
    }
  }
  function drawDetail() {
    const d = detail,
      heading = el('div', 'change-title');
    heading.append(el('span', 'change-kind', labels[d.kind]), el('h3', '', d.file));
    detailPane.replaceChildren(heading);
    if (d.from) detailPane.append(el('p', 'subtle', 'Same contents previously at ' + d.from + '.'));
    const metrics = el('p', 'diff-count');
    if (d.format === 'text')
      metrics.append(
        el('span', 'add', '+' + d.plus),
        el('span', 'remove', '−' + d.minus),
        el('span', '', 'lines'),
      );
    metrics.append(el('span', '', bytes(d.oldBytes) + ' → ' + bytes(d.newBytes)));
    detailPane.append(metrics);
    if (d.media) {
      const views = el('div', 'saved-media');
      if (d.media.left) {
        const file = d.from ?? d.file,
          url =
            '/studio-api/media?' +
            new URLSearchParams({ project: project.id, file, hash: d.media.left.hash });
        views.append(mediaViewer(file, d.media.left, url, 'When opened'));
      }
      if (d.media.right) {
        const url =
          '/studio-api/version-media?' +
          new URLSearchParams({
            project: project.id,
            version: d.media.version,
            file: d.file,
            hash: d.media.right.hash,
          });
        views.append(mediaViewer(d.file, d.media.right, url, 'Working version'));
      }
      detailPane.append(views);
    }
    if (d.modeChanged) detailPane.append(el('p', 'subtle', 'Executable permission changed.'));
    const impact = el('div', 'affected-features');
    impact.append(el('h4', '', 'Recorded features'));
    if (!d.featureCount)
      impact.append(
        el(
          'p',
          'subtle',
          d.kind === 'added'
            ? 'This file was added after the capture.'
            : 'No retained feature recording links to this file revision.',
        ),
      );
    for (const f of d.features) {
      const row = el('div', 'feature-item'),
        name = el('div');
      name.append(
        el('strong', '', featureTitle(f.feature)),
        el(
          'small',
          '',
          f.traces +
            ' ' +
            (f.traces === 1 ? 'recording' : 'recordings') +
            ' · ' +
            (f.editedLineSpans ? 'Included an edited line' : 'Used this file'),
        ),
      );
      const actions = el('div', 'review-actions');
      actions.append(external('Recording', project.workbench, f.exampleTraceId));
      if (f.checkTraceId)
        actions.append(button('Try feature again', () => void tryAgain(f), 'primary'));
      row.append(name, actions);
      impact.append(row);
    }
    if (d.featureOffset > 0)
      impact.append(
        button(
          'Previous features',
          () => void choose(d.file, Math.max(0, d.featureOffset - 25)),
          'text-act',
        ),
      );
    if (d.featureOffset + d.features.length < d.featureCount)
      impact.append(
        button('More features', () => void choose(d.file, d.featureOffset + 25), 'text-act'),
      );
    detailPane.append(impact);
    if (d.format === 'media') return;
    if (d.format !== 'text') {
      const messages = {
        large: 'This file exceeds the 2 MiB text-diff limit.',
        complex: 'This edit exceeds the inline difference limit.',
        binary: 'Binary contents changed.',
        identical: 'The file contents are identical.',
      };
      detailPane.append(el('p', 'subtle', messages[d.format]));
      return;
    }
    const patches = el('div', 'diff-sheet');
    patches.tabIndex = 0;
    patches.setAttribute('role', 'region');
    patches.setAttribute('aria-label', 'Numbered differences');
    for (const h of d.hunks) {
      const part = el('div', 'diff-hunk');
      part.append(el('p', 'diff-anchor', 'Before L' + h.oldStart + '  /  After L' + h.newStart));
      for (const row of h.rows) part.append(diffCodeLine(row.sign, row.text, row.old, row.new));
      patches.append(part);
    }
    const map = editLocationMap(d.editMap, patches, [...patches.querySelectorAll('.diff-anchor')]);
    if (map) detailPane.append(map);
    detailPane.append(patches);
    if (d.omitted || d.shortened)
      detailPane.append(
        el(
          'p',
          'subtle',
          d.omitted + ' lines outside the preview · ' + d.shortened + ' long lines shortened.',
        ),
      );
  }
  async function tryAgain(f) {
    const id = project?.id;
    if (!id || !scan) return;
    const response = await replaceCapture('beginCheck', {
      id: scan.id,
      file: selected,
      feature: f.feature,
      trace: f.checkTraceId,
      rootSpanId: f.checkRootSpanId,
    });
    if (response?.check) {
      check = response.check;
      checkStamp = '';
      renderCheck();
      void updateCheck();
    }
  }
  function renderCheck() {
    if (!check) {
      notice.replaceChildren();
      notice.hidden = true;
      return;
    }
    notice.hidden = false;
    const header = el('div', 'check-header'),
      left = el('div');
    left.append(el('p', 'eyebrow', 'Feature check'), el('h3', '', featureTitle(check.feature)));
    header.append(
      left,
      button(
        'Dismiss',
        async () => {
          const id = project.id;
          await call('dismissCheck', { project: id }).catch(() => {});
          if (project?.id === id) {
            check = null;
            checkSeq++;
            renderCheck();
          }
        },
        'text-act',
      ),
    );
    notice.replaceChildren(header);
    if (check.phase !== 'compared') {
      notice.append(
        el(
          'p',
          'subtle',
          check.message ||
            'Use this feature in the updated preview. Its next matching interaction will appear here.',
        ),
      );
      return;
    }
    const b = check.baseline,
      a = check.current;
    const table = el('table', 'check-table'),
      headers = table.createTHead().insertRow();
    for (const v of ['Recorded evidence', 'Before', 'After']) {
      const th = el('th', '', v);
      th.scope = 'col';
      headers.append(th);
    }
    const body = table.createTBody(),
      codes = (v) => v.responses.map(([code, n]) => code + ' × ' + n).join(', ') || 'None recorded';
    for (const v of [
      ['Operations', b.operations, a.operations],
      ['Operations reporting errors', b.errors, a.errors],
      ['HTTP responses', codes(b), codes(a)],
    ]) {
      const row = body.insertRow(),
        th = el('th', '', v[0]);
      th.scope = 'row';
      row.append(th, el('td', '', v[1]), el('td', v[1] !== v[2] ? 'different' : '', v[2]));
    }
    const paths = check.paths;
    notice.append(
      table,
      ...(check.outside?.before || check.outside?.after
        ? [el('p', 'subtle', 'Only operations connected to this action are compared.')]
        : []),
      el(
        'p',
        'check-summary',
        paths.added || paths.removed || paths.changed
          ? paths.added +
              ' paths added · ' +
              paths.removed +
              ' removed · ' +
              paths.changed +
              ' with different call or error counts'
          : 'The recorded paths and their call and error counts match.',
      ),
    );
    for (const [kind, rows] of Object.entries(check.samples))
      if (rows.length) {
        const d = el('details');
        d.append(
          el(
            'summary',
            '',
            labels[{ added: 'added', removed: 'deleted', changed: 'modified' }[kind]] +
              ' paths (' +
              paths[kind] +
              ')',
          ),
          ...rows.map((s) =>
            el(
              'p',
              'subtle',
              s.name +
                ' · ' +
                s.service +
                (s.beforeCount !== undefined ? ' · ' + s.beforeCount + ' → ' + s.count + ' calls' : ''),
            ),
          ),
        );
        notice.append(d);
      }
    for (const w of check.warnings) notice.append(el('p', 'subtle', w));
    const links = el('div', 'review-actions');
    links.append(
      external('Earlier recording', project.workbench, check.before),
      external('New recording', project.workbench, check.after),
    );
    notice.append(
      links,
      el(
        'small',
        'subtle',
        'This comparison updates as more spans arrive. Check the visible result in the preview.',
      ),
    );
  }
  async function updateCheck() {
    if (!check || !project || !run) return;
    if (check.run !== run.id) {
      check = null;
      renderCheck();
      return;
    }
    const stamp = run.id + '/' + run.revision;
    if (stamp === checkStamp) return;
    checkStamp = stamp;
    const seq = ++checkSeq;
    try {
      const got = await call('checkResult', { project: project.id });
      if (seq === checkSeq) {
        check = got;
        renderCheck();
      }
    } catch (e) {
      if (seq === checkSeq) {
        checkStamp = '';
        notice.append(el('p', 'subtle', e.message));
      }
    }
  }
  return {
    set(p, r) {
      if (project?.id !== p?.id) {
        listSeq++;
        detailSeq++;
        checkSeq++;
        clearTimeout(filterTimer);
        scanning = false;
        scan = null;
        selected = null;
        check = null;
        checkStamp = '';
        root.replaceChildren();
        history.reset();
        renderCheck();
        if (p) shell();
      }
      project = p;
      run = r;
      if (check) void updateCheck();
    },
    open(id, compare) {
      if (project) void history.open(id, compare);
      if (workingFiles?.open && !scanning) void load(true);
    },
    hide() {
      for (const v of root.querySelectorAll('video')) if (!v.paused) v.pause();
      history.hide();
    },
    showNotice(visible) {
      notice.hidden = !visible || !check;
    },
  };
}
