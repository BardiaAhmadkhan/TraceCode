import { historyReport, changedFileRow, changeDistribution } from './history-report.js';
import { evidencePaths } from '/evidence-paths.js';
import { createComparisonView, restoreDialog } from './comparison-view.js';
import { mediaViewer } from './media-viewer.js';
import { diffCodeLine, editLocationMap } from './edit-map.js';
import { el, button, glyph } from '/dom.js';
const formatTime = (n) =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(n);
const description = {
  reported: 'Assistant finished',
  open: 'In progress',
  closed: 'Session finished',
  ended: 'Session ended',
  interrupted: 'Session interrupted',
};
const versionName = (n) => 'Version ' + n;
export function createVersionHistory(call, getProject, adjust, reviewedVersion, afterRestore) {
  const sizing = createComparisonView();
  const host = el('section', 'version-history'),
    title = el('h2', '', 'Version history'),
    message = el('p', 'version-message');
  message.setAttribute('role', 'status');
  const subtitle = el(
    'p',
    'subtle',
    'Revisit a request, try its result, or compare two saved versions.',
  );
  const mast = el('header', 'version-heading'),
    heading = el('div');
  heading.append(title, subtitle);
  const workingState = el('div', 'history-working');
  mast.append(heading, workingState);
  const layout = el('div', 'version-layout'),
    timeline = el('nav', 'version-list'),
    main = el('section', 'version-work');
  timeline.setAttribute('aria-label', 'Requests and saved versions');
  const listHeading = el('div', 'history-list-head'),
    entryList = el('div', 'history-entries'),
    entryCount = el('span', 'history-entry-count');
  listHeading.append(el('h3', '', 'Request history'), entryCount);
  const searchBox = el('label', 'history-search'),
    search = el('input');
  search.type = 'search';
  search.placeholder = 'Find a request';
  search.setAttribute('aria-label', 'Find a request');
  searchBox.append(glyph('search'), search);
  timeline.append(listHeading, searchBox, entryList);
  search.oninput = () => {
    limit = 15;
    entryList.scrollTop = 0;
    drawList();
  };
  entryList.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const rows = [...entryList.querySelectorAll('[data-entry]')],
      index = rows.indexOf(e.target);
    if (index < 0) return;
    e.preventDefault();
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? rows.length - 1
          : Math.max(0, Math.min(rows.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)));
    rows[next].focus();
  });
  layout.append(timeline, main);
  host.append(mast, message, layout);
  let data,
    selected,
    requested,
    requestedCompare = false,
    seq = 0,
    diffSeq = 0,
    fileSeq = 0,
    runSeq = 0,
    visible = false,
    historyTimer,
    pair = null,
    timer,
    limit = 15,
    left,
    right,
    frames,
    results,
    checkPanel,
    runButton,
    openFile,
    reportView,
    currentOffset = 0,
    pendingOffset = null,
    stateKey = '',
    working = false;
  let compareArea,
    expandButton,
    restorePicker,
    expanded = false;
  function endLayout() {
    host.classList.remove('live-comparison');
    if (expanded) expand(false);
  }
  function expand(on) {
    expanded = on;
    compareArea?.classList.toggle('wide-comparison', on);
    if (!compareArea || !expandButton) return;
    expandButton.textContent = on ? 'Return to history' : 'Enlarge previews';
    expandButton.setAttribute('aria-expanded', String(on));
    if (on) {
      compareArea.setAttribute('role', 'dialog');
      compareArea.setAttribute('aria-modal', 'true');
      compareArea.setAttribute('aria-label', 'Expanded version comparison');
    } else {
      compareArea.removeAttribute('role');
      compareArea.removeAttribute('aria-modal');
    }
    expandButton.focus({ preventScroll: true });
  }
  host.addEventListener('keydown', (e) => {
    if (!expanded) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      expand(false);
    } else if (e.key === 'Tab') {
      const controls = [
        ...compareArea.querySelectorAll(
          'button:not(:disabled),select:not(:disabled),iframe,input:not(:disabled),summary,a[href],[tabindex="0"]',
        ),
      ].filter((n) => n.offsetWidth);
      const edge = e.shiftKey ? controls[0] : controls.at(-1);
      if (document.activeElement === edge) {
        e.preventDefault();
        (e.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }
    }
  });
  const project = () => getProject()?.id;
  const api = (name, args = {}) => call(name, { project: project(), ...args });
  function error(e) {
    message.textContent = e.message;
  }
  function active() {
    return data?.requests.find((r) => r.id === selected);
  }
  function chooseRequest(r) {
    requested = null;
    selected = r.id;
    left = r.base;
    right = r.outcome;
    void stop();
    drawList();
    drawResult();
  }
  function chooseEarlier(earlier) {
    selected = earlier.id;
    requested = null;
    diffSeq++;
    fileSeq++;
    openFile = reportView = null;
    void stop();
    drawList();
    const entry = el('header', 'version-request');
    entry.append(
      el('small', 'version-date', formatTime(earlier.stamp)),
      el('h3', '', earlier.task),
      el(
        'p',
        'subtle',
        'This earlier request has no saved source version. The original project is the first runnable capture.',
      ),
    );
    main.replaceChildren(entry);
  }
  function drawList() {
    const focused = timeline.contains(document.activeElement) && document.activeElement.dataset.entry;
    const top = entryList.scrollTop;
    entryList.replaceChildren();
    const entries = [
      ...data.requests.map((r) => ({ stamp: r.stamp, r })),
      ...(data.earlier ?? []).map((r) => ({ stamp: r.stamp, earlier: r })),
      ...data.versions
        .filter((v) => v.kind !== 'request' && v.kind !== 'shared')
        .map((v) => ({ stamp: v.stamp, v })),
    ].sort((a, b) => b.stamp - a.stamp);
    searchBox.hidden = entries.length < 6 && !search.value;
    const term = search.value.trim().toLocaleLowerCase();
    const matching = entries.filter(
      ({ r, v, earlier }) =>
        !term ||
        [
          r?.task,
          earlier?.task,
          v?.label,
          r?.provider,
          v?.id && versionName(v.id),
          r && versionName(r.outcome),
        ]
          .filter(Boolean)
          .join(' ')
          .toLocaleLowerCase()
          .includes(term),
    );
    entryCount.textContent = term ? matching.length + ' / ' + entries.length : String(entries.length);
    if (!matching.length) entryList.append(el('p', 'history-no-match', 'No matching requests.'));
    for (const { r, v, earlier } of matching.slice(0, limit)) {
      const id = r?.id ?? earlier?.id ?? 'v' + v.id,
        row = button(
          '',
          () => {
            if (earlier) {
              chooseEarlier(earlier);
              return;
            }
            if (r) {
              chooseRequest(r);
              return;
            }
            selected = id;
            left = data.versions.find((x) => x.id < v.id)?.id ?? v.id;
            right = v.id;
            void stop();
            drawList();
            drawResult();
          },
          'version-entry',
        );
      row.title = r?.task ?? earlier?.task ?? v.label;
      row.dataset.entry = id;
      row.setAttribute('aria-pressed', String(selected === id));
      const outcome = r && r.base !== r.outcome ? r.outcome : v?.id;
      row.classList.toggle('has-version', !!outcome);
      row.dataset.active = String(!!outcome && data.workingVersions?.[0] === outcome);
      const mark = el('span', 'history-mark');
      mark.setAttribute('aria-hidden', 'true');
      const body = el('span', 'history-entry-body');
      const meta = el(
        'span',
        'history-entry-version',
        outcome ? versionName(outcome) : earlier ? 'Earlier request' : 'Request',
      );
      if (row.dataset.active === 'true') meta.append(el('span', 'history-in-use', 'In use'));
      body.append(
        meta,
        el('strong', '', r?.task ?? earlier?.task ?? v.label),
        el(
          'small',
          '',
          earlier
            ? formatTime(earlier.stamp)
            : r
              ? (r.base === r.outcome && r.phase !== 'open' ? 'No file change · ' : '') +
                (r.reviewed === r.outcome ? 'Reviewed' : (description[r.phase] ?? r.phase))
              : formatTime(v.stamp),
        ),
      );
      row.append(mark, body);
      entryList.append(row);
      if (id === focused) row.focus({ preventScroll: true });
    }
    entryList.scrollTop = top;
    showWorking(data.workingVersions);
    if (matching.length > limit)
      entryList.append(
        button(
          'Show older requests',
          () => {
            const firstNew = limit;
            limit += 20;
            drawList();
            entryList.querySelectorAll('[data-entry]')[firstNew]?.focus();
          },
          'text-act',
        ),
      );
  }
  function showWorking(matches) {
    const text =
      matches == null
        ? 'Working version unavailable'
        : matches.length
          ? versionName(matches[0]) + ' in use'
          : 'Different from saved versions';
    if (workingState.dataset.value === text) return;
    workingState.dataset.value = text;
    workingState.replaceChildren();
    const marker = el('span', 'history-state-mark');
    marker.setAttribute('aria-hidden', 'true');
    marker.dataset.matched = String(!!matches?.length);
    const label = el('div');
    label.append(el('small', '', 'Working folder'), el('strong', '', text));
    workingState.append(marker, label);
  }
  function optionText(v, matches) {
    const status =
      matches?.[0] === v.id ? 'Active · ' : matches?.includes(v.id) ? 'Same files as active · ' : '';
    return versionName(v.id) + ' · ' + status + v.label.slice(0, 70);
  }
  function openRestore(version) {
    restoreDialog({
      project: project(),
      version,
      call,
      completed: async (result) => {
        await stop();
        await afterRestore(result);
      },
    });
  }
  function historicalRestore() {
    const group = el('div', 'comparison-restore-picker'),
      note = el('span', 'working-version-note'),
      choice = el('select'),
      action = button(
        'Restore…',
        () => {
          if (choice.value) openRestore(Number(choice.value));
        },
        'quiet',
      );
    choice.setAttribute('aria-label', 'Version to restore');
    choice.add(new Option('Choose a version to restore', ''));
    for (const id of [left, right]) choice.add(new Option(versionName(id), String(id)));
    choice.onchange = () => {
      action.disabled = !choice.value;
    };
    action.disabled = true;
    group.append(note, choice, action);
    group.hidden = true;
    return group;
  }
  function paintWorking(matches = null) {
    const key = JSON.stringify(matches ?? null);
    let moveFocus = false;
    if (compareArea.dataset.working !== key) {
      compareArea.dataset.working = key;
      const oldActive = data.workingVersions?.[0];
      data.workingVersions = matches;
      showWorking(matches);
      if (oldActive !== matches?.[0]) drawList();
      for (const select of compareArea.querySelectorAll('.version-choice select'))
        for (const [i, option] of Array.from(select.options).entries())
          option.textContent = optionText(data.versions[i], matches);
      const any = matches?.includes(left) || matches?.includes(right);
      moveFocus = !!any && restorePicker.contains(document.activeElement);
      restorePicker.hidden = !!any;
      restorePicker.querySelector('.working-version-note').textContent =
        matches === null
          ? 'Working version unavailable'
          : matches?.length
            ? versionName(matches[0]) + ' is active'
            : 'Working folder has other edits';
    }
    const leftMatches = matches?.includes(left),
      rightMatches = matches?.includes(right);
    const matchingSide =
      leftMatches && rightMatches ? matches[0] : leftMatches ? left : rightMatches ? right : null;
    for (const slot of frames.querySelectorAll('.version-restore-slot')) {
      const id = Number(slot.dataset.version);
      const mode =
        matchingSide === id
          ? 'active'
          : matches?.includes(id)
            ? 'equivalent'
            : matchingSide
              ? 'restore'
              : 'historical';
      if (slot.dataset.mode === mode) continue;
      moveFocus ||= slot.contains(document.activeElement);
      slot.dataset.mode = mode;
      slot.replaceChildren();
      if (mode === 'active' || mode === 'equivalent') {
        const note = el(
          'span',
          'version-working-state',
          mode === 'active' ? 'Active version' : 'Same working files',
        );
        note.prepend(glyph('check'));
        note.title = 'Matches the working folder saved as version ' + matches[0] + '.';
        slot.append(note);
      } else if (mode === 'restore')
        slot.append(
          button(
            'Restore ' + versionName(id).toLowerCase(),
            () => openRestore(id),
            'quiet restore-side',
          ),
        );
    }
    if (moveFocus) {
      const next =
        frames.querySelector('.restore-side') ??
        (!restorePicker.hidden ? restorePicker.querySelector('select') : expandButton);
      next?.focus({ preventScroll: true });
    }
  }
  function versionSelect(label, which) {
    const item = el('label', 'version-choice', label),
      s = el('select');
    s.setAttribute('aria-label', label);
    for (const v of data.versions)
      s.append(new Option(optionText(v, data.workingVersions), String(v.id)));
    s.value = String(which === 'left' ? left : right);
    s.onchange = () => {
      if (which === 'left') left = Number(s.value);
      else right = Number(s.value);
      void stop();
      drawResult();
      compareArea.querySelector('select[aria-label="' + label + '"]')?.focus({ preventScroll: true });
    };
    item.append(s);
    return item;
  }
  function drawResult() {
    diffSeq++;
    fileSeq++;
    openFile = null;
    reportView = null;
    pendingOffset = null;
    main.replaceChildren();
    const r = active(),
      version = data.versions.find((v) => (r ? v.id === r.outcome : 'v' + v.id === selected)),
      group = el('header', 'version-request');
    const book = el('div', 'request-byline');
    if (version && (!r || r.base !== r.outcome))
      book.append(el('span', 'request-version', versionName(version.id)));
    book.append(
      el(
        'small',
        'version-date',
        r
          ? (r.provider === 'claude' ? 'Claude Code' : 'Codex') + ' · ' + formatTime(r.stamp)
          : formatTime(version.stamp),
      ),
    );
    group.append(
      book,
      el(
        'h3',
        '',
        (r?.task ?? version.label).length > 220
          ? (r?.task ?? version.label).slice(0, 215) + '…'
          : (r?.task ?? version.label),
      ),
    );
    if (r?.task.length > 220) {
      const detail = el('details', 'version-checks');
      detail.append(el('summary', '', 'Read full request'), el('p', 'version-summary', r.task));
      group.append(detail);
    }
    if (r?.report?.summary || r?.report?.checks?.length || r?.report?.observedChecks?.length) {
      reportView = historyReport(r.report, async (file, offset) => {
        const current = reportView;
        if ((offset !== currentOffset || pendingOffset !== null) && !(await drawDiff(offset))) return;
        if (current === reportView && offset === currentOffset && openFile?.isConnected)
          await showFile(file);
      });
      group.append(reportView.section);
    }
    if (r && r.versions.some((id) => data.versions.find((v) => v.id === id)?.kind === 'shared'))
      group.append(
        el(
          'p',
          'subtle',
          'More than one request was open during these edits. The saved version is shared.',
        ),
      );
    if (r && r.base === r.outcome)
      group.append(
        el(
          'p',
          'subtle',
          r.phase === 'open' && !r.report?.turn
            ? 'The request is open. Its first saved change will appear here.'
            : 'This request ended without a saved file change.',
        ),
      );
    if (r && (r.base !== left || r.outcome !== right)) {
      group.append(button('Show this request’s versions', () => chooseRequest(r), 'text-act'));
    } else if (r && (r.outcome !== r.base || r.phase !== 'open')) {
      const actions = el('div', 'version-actions');
      const reviewed = button(
        r.reviewed === r.outcome ? 'Reviewed' : 'Mark reviewed',
        async () => {
          try {
            const fresh = await api('versionReviewed', { id: r.id, version: r.outcome });
            if (active()?.id !== fresh.id) return;
            Object.assign(r, fresh);
            reviewedVersion(fresh);
            reviewed.textContent = 'Reviewed';
            reviewed.disabled = true;
            drawList();
            message.textContent = 'Review saved.';
          } catch (e) {
            error(e);
          }
        },
        'quiet',
      );
      reviewed.disabled = r.reviewed === r.outcome;
      actions.append(
        reviewed,
        button('Ask for an adjustment', () => adjust(r), 'text-act'),
      );
      group.append(actions);
    }
    main.append(group);
    if (data.versions.length < 2) {
      main.append(
        el('p', 'version-empty', 'The next saved version will be available to run beside this one.'),
      );
      return;
    }
    const compare = el('section', 'version-compare'),
      controls = el('div', 'version-controls');
    runButton = el('button', 'primary', 'Run side by side');
    runButton.type = 'button';
    runButton.onclick = () => void start();
    runButton.disabled = left === right;
    const direction = el('span', 'compare-direction');
    direction.append(glyph('next'));
    direction.setAttribute('aria-hidden', 'true');
    controls.append(
      versionSelect('Left version', 'left'),
      direction,
      versionSelect('Right version', 'right'),
      runButton,
    );
    compareArea = compare;
    const bar = el('div', 'version-bar');
    expandButton = button('Enlarge previews', () => expand(!expanded), 'text-act');
    expandButton.hidden = true;
    const compareTitle = el('h3', '', 'Compare versions');
    compareTitle.prepend(glyph('compare'));
    bar.append(compareTitle, expandButton);
    frames = el('div', 'version-frames');
    restorePicker = historicalRestore();
    checkPanel = el('div', 'version-check-guide');
    checkPanel.hidden = true;
    compare.append(bar, controls, restorePicker, checkPanel, frames);
    main.append(compare);
    results = el('div', 'version-diff');
    main.append(results);
    if (left === right) {
      results.append(el('p', 'subtle', 'Choose two different versions to compare.'));
      return;
    }
    void drawDiff(0);
  }
  const origins = {
    confirmed: 'Matches request edits',
    mixed: 'Includes other edits',
    observed: 'Observed in working folder',
  };
  async function drawDiff(offset) {
    const token = ++diffSeq;
    pendingOffset = offset;
    fileSeq++;
    try {
      const request = active();
      const references =
        !offset && request?.base === left && request.outcome === right ? reportView?.files : null;
      const d = await api('versionDiff', {
        left,
        right,
        offset,
        request: request?.id,
        ...(references?.length && { references }),
      });
      if (token !== diffSeq) return;
      currentOffset = offset;
      results.replaceChildren();
      if (d.references) reportView?.enable(d.references);
      if (!offset && d.reasoning) {
        const guide = el('details', 'comparison-guidance'),
          summary = el('summary');
        const suggested = d.reasoning.checks ?? [];
        summary.append(
          el('strong', '', 'What to check'),
          el(
            'span',
            '',
            suggested.length
              ? suggested[0].label +
                  (suggested.length > 1 ? ' and ' + (suggested.length - 1) + ' more' : '')
              : 'Recording coverage',
          ),
        );
        const proof = evidencePaths(d.reasoning, getProject()?.workbench, {
          title: 'Recorded checks',
          showEmpty: true,
        });
        guide.append(summary, proof);
        checkPanel.replaceChildren(guide);
        checkPanel.hidden = false;
      }
      const header = el('h4', '', d.total + ' changed ' + (d.total === 1 ? 'file' : 'files'));
      const heading = el('div', 'version-files-head');
      heading.append(header);
      if (d.total && d.kinds) heading.append(changeDistribution(d.kinds));
      results.append(heading);
      const supporting = el('details', 'version-artifacts');
      supporting.append(el('summary', '', 'Supporting files (' + d.support + ')'));
      const list = el('div', 'version-paths');
      results.append(list);
      for (const entry of d.rows) {
        const row = changedFileRow(entry, origins[entry.attribution], () => {
          if (row.getAttribute('aria-expanded') === 'true') closeFile(row);
          else void showFile(entry.file);
        });
        (entry.support ? supporting : list).append(row);
      }
      if (d.rows.some((x) => x.support)) results.append(supporting);
      const pager = el('div', 'version-actions');
      if (offset > 0)
        pager.append(
          button('Previous files', () => void drawDiff(Math.max(0, offset - 80)), 'text-act'),
        );
      if (offset + d.rows.length < d.total)
        pager.append(button('More files', () => void drawDiff(offset + 80), 'text-act'));
      results.append(pager);
      openFile = el('section', 'version-file-content');
      results.append(openFile);
      return true;
    } catch (e) {
      if (token === diffSeq) error(e);
    } finally {
      if (token === diffSeq) pendingOffset = null;
    }
  }
  function closeFile(control) {
    if (!control?.isConnected || !openFile) return;
    fileSeq++;
    const disclosure = control.closest('details');
    if (disclosure) disclosure.open = true;
    control.setAttribute('aria-expanded', 'false');
    openFile.replaceChildren();
    control.focus();
  }
  async function showFile(file) {
    const token = ++fileSeq,
      panel = openFile;
    try {
      const d = await api('versionDiff', { left, right, file, request: active()?.id });
      if (token !== fileSeq || panel !== openFile || !panel?.isConnected) return;
      const control = results.querySelector('[data-file="' + CSS.escape(file) + '"]');
      for (const row of results.querySelectorAll('.version-file'))
        row.setAttribute('aria-expanded', String(row === control));
      const heading = el('h4', '', file);
      heading.tabIndex = -1;
      const bar = el('div', 'diff-detail-head'),
        back = button('Back to changed files', () => closeFile(control), 'text-act');
      bar.append(heading, back);
      openFile.replaceChildren(bar);
      if (d.attribution) {
        const detail = {
          confirmed: 'The saved content matches the edits TraceCode recorded for this request.',
          mixed:
            'This request edited the file. Its recorded edits cover only part of the difference between these versions.',
          observed:
            'TraceCode detected this change while the request was open. Its author is unverified.',
        };
        openFile.append(el('p', 'subtle', detail[d.attribution]));
      }
      if (d.media) {
        const versions = el('div', 'saved-media');
        for (const [id, m] of [
          [left, d.media.left],
          [right, d.media.right],
        ])
          if (m) {
            const url =
              '/studio-api/version-media?' +
              new URLSearchParams({ project: project(), version: id, file, hash: m.hash });
            versions.append(mediaViewer(file, m, url, versionName(id)));
          }
        openFile.append(versions);
      }
      if (d.format === 'text') {
        const pre = el('div', 'diff-sheet saved-diff'),
          anchors = [];
        pre.tabIndex = 0;
        pre.setAttribute('role', 'region');
        pre.setAttribute('aria-label', 'Saved file differences');
        let oldLine = 0,
          newLine = 0,
          part;
        for (const line of d.lines) {
          const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line);
          if (match) {
            oldLine = Number(match[1]);
            newLine = Number(match[3]);
            const header = el(
              'p',
              'diff-anchor',
              (match[2] === '0' ? 'Before —' : 'Before L' + oldLine) +
                '  /  ' +
                (match[4] === '0' ? 'After —' : 'After L' + newLine),
            );
            part = el('div', 'diff-hunk');
            part.append(header);
            pre.append(part);
            anchors.push(header);
          } else if (line[0] === '\\') part?.append(el('small', 'diff-newline-note', line.slice(2)));
          else if (part)
            part.append(
              diffCodeLine(
                line[0],
                line.slice(1),
                line[0] === '+' ? null : oldLine++,
                line[0] === '-' ? null : newLine++,
              ),
            );
        }
        const map = editLocationMap(d.editMap, pre, anchors);
        if (map) openFile.append(map);
        openFile.append(pre);
        if (d.partial) openFile.append(el('p', 'subtle', 'Showing the first part of this change.'));
      } else if (d.format !== 'media')
        openFile.append(
          el(
            'p',
            'subtle',
            d.format === 'binary'
              ? 'Binary file · ' + (d.before ?? 0) + ' → ' + (d.after ?? 0) + ' bytes'
              : 'This file exceeds the text comparison limit.',
          ),
        );
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'nearest' });
    } catch (e) {
      if (token === fileSeq) error(e);
    }
  }
  async function stop() {
    runSeq++;
    sizing.clear();
    clearTimeout(timer);
    stateKey = '';
    endLayout();
    const old = pair;
    pair = null;
    if (old) {
      try {
        await call('versionStop', { project: old.project, pair: old.id });
      } catch {}
    }
  }
  async function start(automatic = false) {
    if (left === right || !visible) return;
    runButton.disabled = true;
    const selectedFileGeneration = fileSeq;
    const stopped = stop(),
      token = runSeq,
      p = project(),
      l = left,
      r = right;
    await stopped;
    if (token !== runSeq || !visible || project() !== p) return;
    runButton.textContent = 'Starting both versions…';
    frames.replaceChildren();
    try {
      const found = await call('versionCompare', {
        project: p,
        left: l,
        right: r,
        request: active()?.id,
      });
      if (token !== runSeq || !visible || project() !== p) {
        await call('versionStop', { project: p, pair: found.id }).catch(() => {});
        return;
      }
      pair = { id: found.id, project: p };
      runButton.textContent = 'Stop comparison';
      runButton.disabled = false;
      runButton.onclick = async () => {
        await stop();
        if (visible) drawResult();
      };
      host.classList.add('live-comparison');
      expandButton.hidden = false;
      compareArea.querySelector('.comparison-view-tools')?.remove();
      compareArea.querySelector('.version-bar').after(sizing.controls(frames));
      if (
        automatic !== true ||
        (selectedFileGeneration === fileSeq &&
          Object.values(found.sides).every(
            (s) => !s.error && !['choose-target', 'choose-executable'].includes(s.status),
          ))
      )
        expand(true);
      drawSides(found);
      poll(token);
    } catch (e) {
      if (token === runSeq) {
        error(e);
        runButton.disabled = false;
        runButton.textContent = 'Run side by side';
      }
    }
  }
  function poll(token) {
    timer = setTimeout(async () => {
      if (!pair || token !== runSeq) return;
      try {
        const value = await api('versionState', { pair: pair.id });
        if (token !== runSeq) return;
        drawSides(value);
        poll(token);
      } catch (e) {
        if (token === runSeq) error(e);
      }
    }, 1100);
  }
  function drawSides(value) {
    const key = JSON.stringify(
      Object.entries(value.sides).map(([name, { output, ...s }]) => [name, s]),
    );
    if (key === stateKey) {
      for (const [name, s] of Object.entries(value.sides)) {
        const log = frames.querySelector('[data-log="' + name + '"]');
        if (log && log.textContent !== s.output) log.textContent = s.output || '';
      }
      paintWorking(value.workingVersions);
      return;
    }
    // Preserve an already-interactive side while the other is still starting.
    for (const [side, s] of Object.entries(value.sides)) {
      let pane = frames.querySelector('[data-side="' + side + '"]');
      if (!pane) {
        pane = el('section', 'version-pane');
        pane.dataset.side = side;
        frames.append(pane);
      }
      const { output, ...stable } = s,
        paneKey = JSON.stringify(stable);
      if (pane.dataset.state === paneKey) continue;
      pane.dataset.state = paneKey;
      sizing.unregister(side);
      pane.replaceChildren();
      const h = el('header');
      h.append(el('strong', '', versionName(s.version)), el('span', '', s.status.replaceAll('-', ' ')));
      const slot = el('div', 'version-restore-slot');
      slot.dataset.version = String(s.version);
      h.append(slot);
      pane.append(h);
      const args = { pair: value.id, side };
      if (s.preview) {
        const frame = el('iframe');
        frame.title = versionName(s.version) + ' running project';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-pointer-lock');
        frame.src = s.previewEntry ?? s.preview;
        const viewport = el('div', 'version-viewport');
        viewport.tabIndex = 0;
        viewport.setAttribute('role', 'region');
        viewport.setAttribute('aria-label', versionName(s.version) + ' fitted preview');
        pane.append(viewport);
        sizing.register(side, viewport, frame, active()?.viewport);
        continue;
      }
      if (s.styles?.length) {
        const ul = el('ul', 'version-style-list');
        for (const rule of s.styles)
          ul.append(el('li', '', rule.selector + ' · ' + rule.file + ':' + rule.line));
        pane.append(ul);
        continue;
      }
      if (s.view === 'native-game' && s.status === 'running') {
        const img = el('img', 'version-display');
        img.alt = versionName(s.version) + ' running game';
        img.tabIndex = 0;
        img.src =
          '/studio-api/version-display?' +
          new URLSearchParams({ ...args, run: s.run, project: project() });
        pane.append(img);
        for (const type of ['keydown', 'keyup'])
          img.addEventListener(type, (e) => {
            if (
              [
                'ArrowLeft',
                'ArrowRight',
                'ArrowUp',
                'ArrowDown',
                'Enter',
                'Escape',
                ' ',
                'w',
                'a',
                's',
                'd',
              ].includes(e.key)
            ) {
              e.preventDefault();
              void api('versionInput', { ...args, input: { type, key: e.key } }).catch(error);
            }
          });
        img.onclick = (e) => {
          img.focus();
          const box = img.getBoundingClientRect();
          void api('versionInput', {
            ...args,
            input: {
              type: 'pointer',
              x: Math.min(959, Math.floor((960 * (e.clientX - box.left)) / box.width)),
              y: Math.min(539, Math.floor((540 * (e.clientY - box.top)) / box.height)),
            },
          }).catch(error);
        };
        continue;
      }
      if (s.notice) pane.append(el('p', 'version-message', s.notice));
      if (s.error) pane.append(el('p', 'version-message', s.error));
      if (s.status === 'choose-target' || s.error || s.status === 'choose-executable') {
        for (const t of s.targets.filter((t) => !t.blocked))
          for (const exe of s.status === 'choose-executable' && t.id === s.target
            ? (s.executable ?? [])
            : [undefined])
            pane.append(
              button(
                exe ?? 'Run ' + t.title,
                () =>
                  void api('versionLaunch', { ...args, target: t.id, executable: exe }).catch(error),
                'quiet',
              ),
            );
        if (!s.targets.some((t) => !t.blocked) && !s.error)
          pane.append(
            el('p', 'subtle', s.targets[0]?.blocked ?? 'There is no runnable target in this version.'),
          );
      }
      const log = el('pre', 'version-log', s.output || '');
      log.dataset.log = side;
      pane.append(log);
      if (s.view === 'console' && s.status === 'running') {
        const form = el('form', 'version-actions'),
          input = el('input'),
          send = el('button', 'quiet', 'Send');
        input.setAttribute('aria-label', 'Input for ' + versionName(s.version));
        form.append(input, send);
        form.onsubmit = (e) => {
          e.preventDefault();
          void api('versionInput', { ...args, input: { text: input.value } })
            .then(() => (input.value = ''))
            .catch(error);
        };
        pane.append(form);
      }
    }
    paintWorking(value.workingVersions);
    sizing.paint();
    stateKey = key;
  }
  function syncHistory(value) {
    const old = active(),
      firstComparison = data.versions.length < 2 && value.versions.length >= 2;
    const followed = old && left === old.base && right === old.outcome;
    data = value;
    drawList();
    const current = active();
    if (!pair && current && followed && old.outcome !== current.outcome) {
      right = current.outcome;
      drawResult();
    } else if (
      !pair &&
      ((firstComparison && (current || data.versions.some((v) => 'v' + v.id === selected))) ||
        (current &&
          old &&
          (old.phase !== current.phase ||
            old.reviewed !== current.reviewed ||
            JSON.stringify(old.report) !== JSON.stringify(current.report))))
    ) {
      drawResult();
    } else if (compareArea?.isConnected) {
      for (const s of compareArea.querySelectorAll('.version-choice select')) {
        const selectedVersion = s.value;
        s.replaceChildren(
          ...data.versions.map((v) => new Option(optionText(v, value.workingVersions), String(v.id))),
        );
        s.value = selectedVersion;
      }
      paintWorking(value.workingVersions);
    }
  }
  function watchHistory(delay = 1500) {
    clearTimeout(historyTimer);
    if (!visible || !data) return;
    const token = seq;
    historyTimer = setTimeout(async () => {
      let next = 1500;
      const retrying = 'Version history could not refresh. Retrying…';
      try {
        if (!document.hidden && !working) {
          const value = await api('versions', { knownGeneration: data.generation });
          if (token !== seq || !visible) return;
          if (!value.unchanged) syncHistory(value);
          if (message.textContent === retrying) message.textContent = '';
        }
      } catch {
        if (token === seq && visible && !message.textContent) message.textContent = retrying;
        next = 5500;
      } finally {
        if (token === seq && visible) watchHistory(next);
      }
    }, delay);
  }
  async function open(id, compare = false) {
    visible = true;
    if (typeof id === 'string') {
      requested = id;
      requestedCompare = compare;
    }
    if (working) return;
    clearTimeout(historyTimer);
    working = true;
    const p = project(),
      token = ++seq;
    message.textContent = 'Checking the working folder…';
    try {
      const value = await call('versions', { project: p, refresh: true });
      if (token !== seq || project() !== p || !visible) return;
      const previous = active(),
        followed = previous && left === previous.base && right === previous.outcome;
      data = value;
      const explicit = data.requests.find((r) => r.id === requested);
      const saved = !explicit && data.versions.find((v) => 'v' + v.id === selected);
      const earlier = !explicit && data.earlier?.find((r) => r.id === selected);
      const remembered = !explicit && data.requests.find((r) => r.id === selected);
      const r = explicit || remembered || data.requests[0];
      const launch = requestedCompare;
      requested = null;
      requestedCompare = false;
      if (earlier) chooseEarlier(earlier);
      else if (
        (saved || (remembered && !followed)) &&
        [left, right].every((id) => data.versions.some((v) => v.id === id))
      ) {
        drawList();
        drawResult();
      } else if (r) {
        if (explicit && search.value) {
          search.value = '';
          limit = 15;
        }
        chooseRequest(r);
        if (launch && left !== right && r.targetChoice) await start(true);
      } else {
        selected = 'v' + data.versions[0].id;
        right = data.versions[0].id;
        left = data.versions[1]?.id ?? right;
        drawList();
        drawResult();
      }
      message.textContent = '';
    } catch (e) {
      if (token === seq) {
        message.textContent = e.message;
        message.append(
          ' ',
          button('Try again', () => void open(), 'text-act'),
        );
      }
    } finally {
      if (token === seq) {
        working = false;
        if (requested && data && !message.textContent) void open(requested, requestedCompare);
        else watchHistory();
      }
    }
  }
  return {
    host,
    open,
    hide() {
      for (const video of host.querySelectorAll('video')) if (!video.paused) video.pause();
      if (visible) {
        visible = false;
        clearTimeout(historyTimer);
        seq++;
        diffSeq++;
        fileSeq++;
        working = false;
        void stop();
      }
    },
    reset() {
      this.hide();
      data = null;
      selected = requested = null;
      requestedCompare = false;
      limit = 15;
      search.value = '';
      entryList.replaceChildren();
      reportView = null;
      workingState.replaceChildren();
      delete workingState.dataset.value;
      main.replaceChildren();
      message.textContent = '';
    },
  };
}
