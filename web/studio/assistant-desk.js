import { evidencePaths } from '/evidence-paths.js';
import { el, button } from '/dom.js';
import { approaches } from './task-intent.js';
import { bindRecentRequests } from './recent-requests.js';
const $ = (s) => document.querySelector(s);
const labelOf = (id) => (id === 'claude' ? 'Claude Code' : 'Codex');
const bytes = (n) => (n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KiB');

export function sourceAmount(m) {
  const lines = m.lines + (m.lines === 1 ? ' source line' : ' source lines');
  if (!m.partialLines) return lines;
  const excerpts = m.partialLines + (m.partialLines === 1 ? ' partial line' : ' partial lines');
  return m.lines ? lines + ' and ' + excerpts : excerpts;
}

export function createAssistantDesk({
  enterProjectDesk,
  openSource,
  collectEvidence,
  call,
  state,
  changed,
  invalidate,
  notify,
  onAccount,
  onLogin,
  onRefresh,
  onRestore,
  onIdea,
  onChooseWording,
  onResolveLocation,
}) {
  let version = 0,
    timer,
    lastKey = '',
    pending,
    prepared,
    lastForeground,
    problem = '',
    reference = null,
    adjustment = null,
    imageTurn = 0,
    readingDraft = 0,
    loadingImage = false,
    accountStamp = '';
  const outcome = $('#outcome'),
    connection = $('#connection-panel');
  function form() {
    const { project, selection, hint } = state();
    return {
      project,
      provider: $('#client').value,
      selection: selection ?? null,
      pickId: hint?.pickId,
      task: $('#task').value.trim(),
      followupId: adjustment?.id,
      outcome: outcome.value.trim(),
      referenceId: reference?.id,
    };
  }
  let ideaStamp = '',
    ideas = [],
    ideaTurn = 0;
  function drawIdeas() {
    const host = $('#ideas-list'),
      area = $('#request-ideas'),
      a = form();
    area.hidden = !a.project || !!a.task || !!a.selection || !ideas.length;
    if (area.hidden) return;
    host.replaceChildren();
    for (const idea of ideas) {
      const item = button('', () => onIdea(idea, true), 'idea-link');
      const words = el('span');
      words.append(el('strong', '', idea.title), el('small', '', idea.detail));
      item.append(words, el('span', 'idea-arrow', '→'));
      host.append(item);
    }
  }
  async function visit(stamp) {
    if (!state().project || stamp === ideaStamp) return;
    ideaStamp = stamp;
    if (
      form().task &&
      prepared &&
      !pending &&
      !readingDraft &&
      !$('#chat-context-dialog').open &&
      $('#request-preview').hidden
    ) {
      lastKey = '';
      schedule(0);
    }
    const seq = ++ideaTurn,
      project = state().project;
    try {
      const list = await call('requestIdeas', { project });
      if (seq !== ideaTurn || state().project !== project) return;
      ideas = list;
      drawIdeas();
      content();
    } catch {
      if (seq === ideaTurn) areaReset();
    }
  }
  function areaReset() {
    ideas = [];
    drawIdeas();
  }
  function content() {
    const a = form(),
      b = prepared?.brief;
    const choice = b?.wordingChoice;
    const picker = $('#wording-choice');
    const recovery = prepared?.continuity?.items?.find((i) => i.unresolved);
    picker.hidden = !choice && !recovery;
    const options = $('#wording-options');
    if (recovery) {
      const item = state().hint?.members?.[recovery.index],
        label = item?.label ?? state().hint?.label ?? recovery.file;
      const optionsList = recovery.options ?? [],
        packetId = prepared.id;
      $('#wording-question').textContent =
        optionsList.length > 1
          ? 'Which location contains “' + label + '”?'
          : optionsList.length === 1
            ? 'Is this the current location for “' + label + '”?'
            : 'TraceCode couldn’t locate “' + label + '” after the edits.';
      if (options.dataset.packet !== packetId) {
        const choose = async (index) => {
          if (prepared?.id !== packetId || state().starting) return;
          try {
            await onResolveLocation(packetId, recovery.index, index);
          } catch (e) {
            notify(e.message);
            if (prepared?.id === packetId) await prepare(true).catch(() => {});
          }
        };
        options.replaceChildren(
          ...optionsList.map((point, index) => {
            const distinct =
              point.label && optionsList.filter((o) => o.label === point.label).length === 1;
            const word = distinct
              ? point.label
              : point.file +
                (optionsList.some((o) => o !== point && o.file === point.file)
                  ? ' · L' + point.line + (point.column ? ':' + point.column : '')
                  : '');
            const control = button(word, () => void choose(index), 'quiet');
            control.title = point.file + ' · line ' + point.line;
            return control;
          }),
          button('Remove from request', () => void choose(null), 'text-act'),
        );
        options.dataset.packet = packetId;
      }
    } else if (choice) {
      const question = 'Which “' + choice.wording + '” do you mean?';
      if ($('#wording-question').textContent !== question)
        $('#wording-question').textContent = question;
      const packetId = prepared.id;
      if (options.dataset.packet !== packetId) {
        options.replaceChildren(
          ...choice.options.map((o, index) =>
            button(
              o.label,
              async () => {
                if (prepared?.id !== packetId || state().starting) return;
                try {
                  await onChooseWording(packetId, index, o.label + ' · ' + choice.wording);
                } catch (e) {
                  notify(e.message);
                  if (prepared?.id === packetId) await prepare(true).catch(() => {});
                }
              },
              'quiet',
            ),
          ),
        );
        options.dataset.packet = prepared.id;
      }
    } else if (options.childElementCount) {
      options.replaceChildren();
      delete options.dataset.packet;
    }
    $('#intent-title').textContent = b?.appearance
      ? b.recording
        ? 'Appearance and behavior'
        : 'Appearance and source'
      : b?.recording
        ? 'Recorded behavior'
        : 'Project evidence';
    $('#intent-detail').textContent = b?.recording?.matched
      ? 'Matched your request to “' + b.recording.matched + '” in this run.'
      : '';
    $('#intent-detail').hidden = !$('#intent-detail').textContent;
    $('#outcome-prompt').textContent = (approaches[b?.intent] ?? approaches.general).question;
    drawIdeas();
    const list = $('#brief-evidence');
    list.replaceChildren();
    if (!b) {
      if (a.task && problem)
        list.append(
          button(
            'Retry preparation',
            () => {
              lastKey = '';
              schedule(0);
            },
            'text-act',
          ),
        );
      return;
    }
    const linked = evidencePaths(b.reasoning, state().workbench, { title: 'Connected evidence' });
    if (linked) list.append(linked);
    const rows = [];
    if (prepared.continuity) {
      const { matched, unresolved } = prepared.continuity;
      if (matched)
        rows.push([
          'Updated selection',
          matched +
            ' ' +
            (matched === 1 ? 'location matched' : 'locations matched') +
            ' to the current code',
        ]);
      if (unresolved)
        rows.push([
          'Needs another look',
          prepared.continuity.items?.some((i) => i.unresolved)
            ? 'Choose a location in your message or remove the missing item.'
            : 'Some recorded locations could not be matched to the current source.',
        ]);
    }
    if (b.members?.length) rows.push(['Selected items', b.members.length + ' in this request']);
    if (b.appearance)
      rows.push([
        'Preview at selection',
        b.appearance.viewport.join(' × ') +
          ' px · ' +
          b.appearance.tag +
          ' ' +
          b.appearance.box.join(' × ') +
          ' px',
      ]);
    const memberRecords = b.members?.map((m) => m.recording).filter(Boolean) ?? [];
    if (!b.recording && memberRecords.length)
      rows.push([
        'Recorded execution',
        memberRecords.length +
          ' ' +
          (memberRecords.length === 1 ? 'recording' : 'recordings') +
          ' in this request',
      ]);
    if (b.recording)
      rows.push([
        'Recorded execution',
        b.recording.operations + ' operations · ' + b.recording.errors + ' reporting errors',
      ]);
    if (reference) rows.push(['Reference image', reference.name]);
    if (prepared.wholeFiles?.length) rows.push(['Whole files', prepared.wholeFiles.join(', ')]);
    if (prepared.fileAssets?.length)
      rows.push([
        'Selected project files',
        prepared.fileAssets
          .map(
            (a) =>
              a.file +
              (a.visualId
                ? a.kind === 'video'
                  ? ' (sampled frames)'
                  : ' (image attached)'
                : ' (file reference)'),
          )
          .join(', '),
      ]);
    if (prepared.ledger.length)
      rows.push([
        'Verified source',
        prepared.metrics.files +
          ' of ' +
          prepared.metrics.projectFiles +
          ' source files · ' +
          sourceAmount(prepared.metrics),
      ]);
    for (const [name, value] of rows) {
      const row = el('div', 'brief-fact');
      row.append(el('span', '', name), el('strong', '', value));
      list.append(row);
    }
    if (recovery)
      list.append(
        button(
          'Review selection',
          () => {
            if ($('#chat-context-dialog').open) $('#chat-context-dialog').close();
            $('#wording-options button')?.focus();
          },
          'text-act',
        ),
      );
    const followed = prepared.continuity?.locations.filter((loc) => loc.via || loc.renamed);
    if (followed?.length) {
      const detail = el('details', 'measured-styles');
      detail.append(el('summary', '', 'How the selection was matched'));
      for (const loc of followed) {
        const at = (file, line) => file + ' · L' + line;
        const row = el('div', 'brief-fact');
        row.append(
          el('span', '', loc.renamed ? 'Matched after a rename' : 'Followed across edits'),
          el(
            'strong',
            '',
            [
              at(loc.file, loc.line),
              ...(loc.via ? [at(loc.via.file, loc.via.line)] : []),
              at(loc.currentFile, loc.currentLine),
            ].join(' → '),
          ),
        );
        detail.append(row);
      }
      list.append(detail);
    }
    if (b.members?.length) {
      const detail = el('details', 'measured-styles');
      detail.append(el('summary', '', 'Evidence by item'));
      for (const [index, item] of b.members.entries()) {
        const row = el('div', 'brief-fact');
        row.append(el('strong', '', item.label));
        const moved = prepared.continuity?.items?.find((i) => i.index === index);
        const src =
          moved?.current ?? item.location ?? (item.selection.kind === 'source' ? item.selection : null);
        row.append(
          el(
            'small',
            '',
            [
              moved?.unresolved
                ? 'Current source needs a selection'
                : src
                  ? src.file + ' · L' + src.line
                  : item.title,
              item.appearance ? item.appearance.box.join(' × ') + ' px' : null,
              item.recording ? item.recording.operations + ' recorded operations' : null,
            ]
              .filter(Boolean)
              .join(' · '),
          ),
        );
        detail.append(row);
      }
      list.append(detail);
    }
    if (b.appearance) {
      const detail = el('details', 'measured-styles');
      detail.append(el('summary', '', 'Measured appearance'));
      const values = el('dl');
      for (const [label, key] of [
        ['Text', 'color'],
        ['Background', 'backgroundColor'],
        ['Type size', 'fontSize'],
        ['Weight', 'fontWeight'],
        ['Padding', 'padding'],
      ]) {
        const value = b.appearance.css[key];
        if (!value) continue;
        const row = el('div'),
          dd = el('dd');
        if (['color', 'backgroundColor'].includes(key) && CSS.supports('color', value)) {
          const sample = el('span', 'paint-swatch');
          sample.style.backgroundColor = value;
          dd.append(sample);
        }
        dd.append(value);
        row.append(el('dt', '', label), dd);
        values.append(row);
      }
      detail.append(values);
      list.append(detail);
    }
    const workflows = b.recording?.steps
      ? [b]
      : (b.members ?? []).filter((member) => member.recording?.steps);
    for (const entry of workflows) {
      const workflow = entry.recording;
      const walk = el('details', 'measured-styles');
      walk.append(
        el(
          'summary',
          '',
          (workflows.length === 1 ? 'Review ' : entry.label + ' · ') +
            workflow.steps.length +
            (workflow.steps.length === 1 ? ' workflow step' : ' workflow steps'),
        ),
      );
      const steps = el('ol');
      for (const step of workflow.steps)
        steps.append(el('li', '', step.label + ' · ' + step.layers.join(', ')));
      walk.append(steps);
      list.append(walk);
    }
    if (b.performance?.findings.length) {
      const panel = el('div', 'suggested-files');
      panel.append(el('h4', '', 'Timing evidence'));
      for (const f of b.performance.findings.slice(0, 2)) {
        const row = el('div', 'file-reason');
        const duration = (n) => Number(n.toFixed(1)) + ' ms';
        row.append(
          el('strong', '', f.name),
          el(
            'small',
            '',
            (f.calls > 1
              ? (f.metric === 'maximum' ? 'Slowest' : 'Median') + ' of ' + f.calls + ' calls · '
              : '') +
              duration(f.before) +
              ' before · ' +
              duration(f.after) +
              ' in this recording',
          ),
        );
        if (f.pair)
          row.append(
            el(
              'small',
              '',
              f.pair.names.join(' and ') +
                ' overlapped for ' +
                duration(f.pair.before) +
                ' before and ' +
                duration(f.pair.after) +
                ' here.',
            ),
          );
        else if (f.kind === 'overlap_loss')
          row.append(el('small', '', 'The calls overlapped less in this recording.'));
        else if (f.visibility === 'fully-overlapped')
          row.append(
            el(
              'small',
              '',
              f.calls > 1
                ? 'Other recorded work overlapped these calls throughout.'
                : 'Other recorded work overlapped this operation throughout.',
            ),
          );
        else
          row.append(
            el(
              'small',
              '',
              'More of this time was outside other recorded branches in ' + f.scope + '.',
            ),
          );
        if (f.source)
          row.append(
            button(
              f.source.file + ' · L' + f.source.line,
              () => openSource(f.source.file, f.source.line),
              'text-act',
            ),
          );
        panel.append(row);
      }
      list.append(panel);
    }
    const recordings = b.recording
      ? [b.recording]
      : (b.members ?? []).map((m) => m.recording).filter(Boolean);
    const work = recordings.flatMap((r) => r.steps ?? [r]).filter((step) => step.background);
    if (work.length) {
      const details = el('details', 'suggested-files');
      details.append(el('summary', '', 'Background work'));
      for (const step of work) {
        const bg = step.background;
        for (const w of bg.workers) {
          const row = el('div', 'file-reason');
          const status =
            w.scope === 'boundary'
              ? 'Only the connection is known (' + w.reasons.join(', ') + ').'
              : w.scope === 'already-in-action'
                ? 'Included in the recorded action.'
                : (w.operations ?? 0) +
                  ' recorded operations' +
                  (w.errors ? ' · ' + w.errors + ' reporting errors' : '');
          row.append(
            el('strong', '', w.consumer.name),
            el('small', '', [step.label, w.consumer.service, status].filter(Boolean).join(' · ')),
          );
          for (const site of w.failureSites ?? []) {
            const range = prepared.ledger.find(
              (r) => r.file === site.file && r.first <= site.line && r.last >= site.line,
            );
            row.append(el('small', '', site.operation));
            if (range) {
              const link = button(
                site.file + ' · L' + site.line,
                () => openSource(site.file, site.line, site.column),
                'chosen-source',
              );
              if (site.relation === 'nearest verified caller')
                link.setAttribute(
                  'aria-label',
                  'Open nearest verified caller at ' + site.file + ' line ' + site.line,
                );
              row.append(link);
            }
          }
          details.append(row);
        }
        if (bg.withoutConsumer)
          details.append(
            el(
              'p',
              '',
              'Worker telemetry is unavailable for ' +
                bg.withoutConsumer +
                ' publishing ' +
                (bg.withoutConsumer === 1 ? 'operation.' : 'operations.'),
            ),
          );
        if (bg.limitedBy.length)
          details.append(el('p', '', 'Some background work exceeded the recording search limits.'));
      }
      list.append(details);
    }
    if (b.recording && b.runtime) {
      const facts = el('div', 'brief-fact');
      facts.append(el('span', '', 'Reported layers'), el('strong', '', b.recording.layers.join(' · ')));
      list.append(facts);
      const measured = b.recording.uncovered ?? b.recording.slowest;
      if (measured) {
        const timing = el('div', 'brief-fact');
        timing.append(
          el(
            'span',
            '',
            b.recording.uncovered
              ? 'Time outside recorded child operations'
              : 'Longest recorded operation',
          ),
          el('strong', '', measured.name + ' · ' + measured.ms + ' ms'),
        );
        list.append(timing);
      }
    }
    const included = new Map(b.candidates.filter((c) => c.included).map((c) => [c.file, c.reason]));
    if (included.size) {
      const group = el('details', 'suggested-files');
      group.append(el('summary', '', 'Why these files?'));
      for (const [file, reason] of included) {
        const row = el('div', 'file-reason');
        row.append(el('strong', '', file), el('small', '', reason));
        group.append(row);
      }
      list.append(group);
    }
    if (b.runtime && !b.recording && !b.reasoning?.checks?.length && state().preview) {
      const note = el('div', 'brief-question');
      note.append(
        el('p', '', 'Record the action to see which code ran.'),
        button('Record in preview', () => collectEvidence(null), 'text-act'),
      );
      list.append(note);
    }
    if (b.appearance && state().preview) {
      const language = a.task + ' ' + a.outcome;
      const match = language.match(/\b(\d{3,4})\s*(?:px|pixels)\b/i);
      const requested = match
        ? Number(match[1])
        : /\b(phone|mobile|narrow)\b/i.test(language)
          ? 390
          : null;
      if (
        requested >= 240 &&
        requested <= 1920 &&
        Math.abs(b.appearance.viewport[0] - requested) > 12
      ) {
        const note = el('div', 'brief-question');
        note.append(
          el(
            'p',
            '',
            'Your reference was measured at ' +
              b.appearance.viewport[0] +
              ' px. Check the requested width before sending.',
          ),
          button('Inspect at ' + requested + ' px', () => collectEvidence(requested), 'text-act'),
        );
        list.append(note);
      }
    }
    const check = el('details', 'brief-check');
    check.append(el('summary', '', 'How to check it'), el('p', '', b.outcome || b.check));
    list.append(check);
    if (b.coverage && b.coverage.contents < b.coverage.paths)
      list.append(
        el(
          'small',
          'brief-coverage',
          'Searched ' + b.coverage.contents + ' file bodies and ' + b.coverage.paths + ' paths.',
        ),
      );
  }
  function updateState() {
    $('#brief-state').textContent =
      problem ||
      (!form().task
        ? ''
        : prepared
          ? prepared.ledger.length
            ? 'Prepared locally · ' + bytes(prepared.metrics.bytes) + ' of source and context'
            : prepared.fileAssets?.length
              ? 'Prepared locally · ' +
                prepared.fileAssets.length +
                ' selected project ' +
                (prepared.fileAssets.length === 1 ? 'file' : 'files')
              : 'Prepared locally · no matching source'
          : 'Finding relevant evidence…');
  }
  function prepare(refreshRecording = false) {
    clearTimeout(timer);
    const a = form(),
      key = JSON.stringify(a);
    if (!a.project || !a.task)
      return Promise.reject(new Error('Describe what you would like to work on.'));
    if (loadingImage) return Promise.reject(new Error('The reference image is still being prepared.'));
    if (key === lastKey && prepared && !refreshRecording) return Promise.resolve(prepared);
    if (pending?.key === key) {
      if (!refreshRecording || pending.fresh) return pending.promise;
      return pending.promise.then(() => prepare(true));
    }
    const rev = ++version;
    lastKey = key;
    problem = '';
    const promise = call('prepareTask', { ...a, drafting: !refreshRecording })
      .then((packet) => {
        if (rev !== version || key !== JSON.stringify(form()))
          throw Error('The request changed during preparation.');
        prepared = packet;
        lastForeground = refreshRecording ? packet.id : undefined;
        content();
        updateState();
        changed();
        return packet;
      })
      .catch((e) => {
        if (rev === version) {
          problem = e.message;
          prepared = null;
          content();
          updateState();
          changed();
        }
        throw e;
      })
      .finally(() => {
        if (pending?.rev === rev) pending = null;
      });
    pending = { key, promise, rev, fresh: refreshRecording };
    return promise;
  }
  function schedule(delay = 460) {
    clearTimeout(timer);
    const a = form(),
      key = JSON.stringify(a);
    if (lastKey === key && (pending || prepared)) return;
    invalidate();
    version++;
    pending = null;
    prepared = null;
    lastKey = key;
    problem = '';
    content();
    updateState();
    changed();
    if (a.project && a.task && !loadingImage)
      timer = setTimeout(() => void prepare().catch(() => {}), delay);
  }
  function displayImage() {
    $('#reference-row').hidden = !reference;
    if (reference) {
      $('#reference-thumb').src = reference.thumb;
      $('#reference-name').textContent =
        reference.name +
        ' · ' +
        reference.width +
        ' × ' +
        reference.height +
        ' · ' +
        bytes(reference.bytes);
    } else $('#reference-thumb').removeAttribute('src');
  }
  function reset(saved) {
    clearTimeout(timer);
    version++;
    imageTurn++;
    loadingImage = false;
    pending = null;
    prepared = null;
    lastKey = '';
    problem = '';
    reference = saved?.reference ?? null;
    setAdjustment(saved?.adjustment ?? null);
    outcome.value = saved?.outcome ?? '';
    $('#outcome-row').hidden = !outcome.value;
    $('#add-outcome').setAttribute('aria-expanded', String(!!outcome.value));
    displayImage();
    $('#reference-file').value = '';
    $('#add-reference').disabled = false;
    for (const dlg of [$('#history-dialog'), $('#image-dialog')]) if (dlg.open) dlg.close();
    content();
    updateState();
  }
  function setAdjustment(row) {
    adjustment = row;
    $('#adjustment-row').hidden = !row;
    $('#adjustment-title').textContent = row
      ? 'Following up on version ' + row.outcome + ' · ' + row.task
      : '';
  }
  $('#clear-adjustment').onclick = () => {
    setAdjustment(null);
    schedule(0);
  };
  function connections() {
    const { clients, client, session, starting } = state(),
      key = JSON.stringify([clients, client, session?.id, session?.provider, starting]);
    if (key === accountStamp) return;
    accountStamp = key;
    const host = $('#connection-list');
    host.replaceChildren();
    for (const id of ['codex', 'claude']) {
      const c = clients.find((c) => c.id === id),
        row = el('section', 'connection-row'),
        info = el('div'),
        actions = el('div', 'connection-actions');
      const status = c?.available
        ? (c.signedIn === true
            ? 'Signed in'
            : c.signedIn === false
              ? 'Ready to sign in'
              : 'Installed') +
          ' · ' +
          c.version
        : (c?.issue ?? (clients.length ? 'Client not found' : 'Checking this computer…'));
      info.append(el('h4', '', labelOf(id)), el('p', '', status));
      if (c?.available) {
        const facts = el('details', 'connection-details');
        facts.append(el('summary', '', 'Models and reasoning'));
        const effort = c.capabilities?.efforts ?? [];
        if (c.capabilities?.models?.length)
          facts.append(el('p', '', c.capabilities.models.length + ' models listed by this client'));
        if (effort.length)
          facts.append(el('p', '', 'Reasoning options · ' + effort.filter(Boolean).join(', ')));
        info.append(facts);
        const use = button(
          id === client ? 'Selected assistant' : 'Use ' + labelOf(id),
          () => onAccount(id),
          'quiet',
        );
        use.disabled = id === client || !!session || starting;
        actions.append(use);
        {
          const login = button(
            c.signedIn === true ? 'Open ' + labelOf(id) + ' sign-in' : 'Sign in to ' + labelOf(id),
            () => {
              if ($('#connections-dialog').open) $('#connections-dialog').close();
              onLogin(id);
            },
            'text-act',
          );
          login.disabled = !!session || starting;
          actions.append(login);
        }
      } else if (c?.site) {
        const a = el('a', '', 'Installation guide ↗');
        a.href = c.site;
        a.target = '_blank';
        a.rel = 'noopener';
        actions.append(a);
      }
      row.append(info, actions);
      host.append(row);
    }
    host.append(button('Check connections', onRefresh, 'text-act'));
  }
  function openAccounts() {
    connections();
    $('#connection-slot').append(connection);
    $('#connections-dialog').showModal();
    $('#close-connections').focus();
  }
  $('#connections-dialog').onclose = () => $('#connection-home').append(connection);
  $('#close-connections').onclick = () => $('#connections-dialog').close();
  $('#manage-accounts').onclick = openAccounts;
  $('#connection-open').onclick = () => {
    if ($('#connections-dialog').open) $('#connections-dialog').close();
    enterProjectDesk();
  };
  bindRecentRequests({ currentProject: () => state().project, call, labelOf, onRestore });
  outcome.oninput = () => schedule();
  $('#add-outcome').onclick = () => {
    const row = $('#outcome-row');
    row.hidden = !row.hidden;
    $('#add-outcome').setAttribute('aria-expanded', String(!row.hidden));
    if (!row.hidden) outcome.focus();
  };
  $('#add-reference').onclick = () => $('#reference-file').click();
  async function attach(file) {
    if (!file || !state().project) return;
    const turn = ++imageTurn,
      p = state().project;
    loadingImage = true;
    $('#add-reference').disabled = true;
    notify('Preparing the reference image…');
    changed();
    let bitmap;
    try {
      if (
        !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
        file.size > 12 * 1024 * 1024
      )
        throw Error('Choose a PNG, JPEG or WebP image up to 12 MiB.');
      bitmap = await createImageBitmap(file);
      if (bitmap.width * bitmap.height > 32000000) throw Error('Choose an image under 32 megapixels.');
      let scale = Math.min(1, 1440 / Math.max(bitmap.width, bitmap.height)),
        data;
      const canvas = document.createElement('canvas');
      do {
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        data = canvas.toDataURL('image/png');
        scale *= 0.75;
      } while (data.length > 1398000 && Math.max(canvas.width, canvas.height) > 240);
      if (turn !== imageTurn || state().project !== p) return;
      const info = await call('reference', { project: p, name: file.name, data: data.split(',')[1] });
      if (turn !== imageTurn || state().project !== p) return;
      const ratio = Math.min(1, 160 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
      canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      reference = { ...info, thumb: canvas.toDataURL('image/png') };
      displayImage();
      notify('Reference attached.');
    } catch (e) {
      if (turn === imageTurn) notify(e.message);
    } finally {
      bitmap?.close();
      if (turn === imageTurn) {
        loadingImage = false;
        $('#add-reference').disabled = false;
        $('#reference-file').value = '';
        schedule(0);
        changed();
      }
    }
  }
  $('#view-reference').onclick = async () => {
    if (!reference) return;
    const id = reference.id,
      p = state().project,
      dialog = $('#image-dialog');
    $('#full-reference').removeAttribute('src');
    $('#image-info').textContent = 'Opening image…';
    dialog.showModal();
    try {
      const actual = await call('referencePreview', { project: p, id });
      if (dialog.open && reference?.id === id && state().project === p) {
        $('#full-reference').src = 'data:image/png;base64,' + actual.data;
        $('#image-info').textContent =
          actual.name + ' · ' + actual.width + ' × ' + actual.height + ' px · ' + bytes(actual.bytes);
      }
    } catch (e) {
      if (dialog.open) $('#image-info').textContent = e.message;
    }
  };
  $('#close-image').onclick = () => $('#image-dialog').close();
  $('#image-dialog').onclose = () => $('#full-reference').removeAttribute('src');
  $('#reference-file').onchange = (e) => void attach(e.target.files[0]);
  $('#task').addEventListener('paste', (e) => {
    const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      void attach(file);
    }
  });
  $('#remove-reference').onclick = () => {
    imageTurn++;
    reference = null;
    displayImage();
    schedule(0);
  };
  function controls() {
    const { project } = state();
    connections();
    $('#connection-open').textContent = project
      ? 'Continue in coding desk'
      : state().clients.some((c) => c.id === state().client && c.available)
        ? 'Open a project with ' + labelOf(state().client)
        : 'Open a project folder';
    $('#open-history').hidden = !project;
    $('#connection-home').hidden = !!project;
    $('#guide-panel').hidden = !project || !form().task;
  }
  function resetProject() {
    ideaStamp = '';
    ideaTurn++;
    ideas = [];
    if ($('#connections-dialog').open) $('#connections-dialog').close();
    reset();
  }
  return {
    schedule,
    inspect() {
      const a = form();
      if (
        !a.project ||
        !a.task ||
        pending?.fresh ||
        (prepared && lastForeground === prepared.id && JSON.stringify(a) === lastKey)
      )
        return;
      void prepare(true).catch(() => {});
    },
    async prepare() {
      readingDraft++;
      const key = JSON.stringify(form());
      try {
        try {
          return await prepare(true);
        } catch (e) {
          if (!/request changed/i.test(e.message) || key !== JSON.stringify(form())) throw e;
          return await prepare(true);
        }
      } finally {
        readingDraft--;
      }
    },
    reset,
    resetProject,
    controls,
    openAccounts,
    adjust(row) {
      setAdjustment(row);
      schedule(0);
    },
    visit,
    current: () => prepared,
    busyImage: () => loadingImage,
    saved: () => ({
      outcome: outcome.value,
      reference,
      adjustment,
    }),
  };
}
