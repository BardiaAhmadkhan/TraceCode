import { sessionOutcome } from './session-outcome.js';
import {
  attachmentGroups,
  membershipKey,
  draftLabel,
  normalizeBatches,
} from './selection-attachments.js';
import { createChatView } from './chat-view.js';
import { readOnlyRequest } from './task-intent.js';
import { requestAccess } from './request-language.js';
import { createAssistantDesk, sourceAmount } from './assistant-desk.js';
import { el, button, glyph, shortcut } from '/dom.js';
import { createCallSettings } from './call-settings.js';
const $ = (selector) => document.querySelector(selector);
const bridge = window.top === window && (window.tracecodeDesktop ?? window.chrome?.webview);
export const desktop = !!bridge;
const pending = new Map();
let next = 0,
  project = '',
  selectionSurface = '',
  projectWorkbench,
  packet,
  selection,
  editor,
  clients = [],
  session,
  term,
  fit,
  loadingTerminal,
  request = 0,
  opening = 0,
  view = 'packet',
  starting = false,
  preOutput = [],
  pendingBytes = 0,
  showFiles,
  showItemSource,
  editPreview,
  settingsPanel,
  selectionHint,
  sourceError,
  previewCopy = '',
  previewVersion = 0,
  previewWorkflow;
let reviewSession, followUpSession;
let guide,
  chat,
  handingOff = false,
  lastResult = null;
const drafts = new Map();
export function visitDesk(stamp) {
  void guide?.visit(stamp);
}
export function adjustRequest(row) {
  if (!row) return;
  const draft = $('#task');
  if (
    draft.value.trim() &&
    draft.value.trim() !== row.task &&
    !window.confirm('Replace the current request draft with a follow-up?')
  )
    return;
  draft.value = '';
  guide.reset();
  guide.adjust(row);
  draft.dispatchEvent(new Event('input'));
  chooseView('packet');
  draft.focus();
}
export function reviewedVersion(row) {
  for (const result of [lastResult, session?.result])
    if (result?.id === row.id && result.outcome === row.outcome) result.reviewed = row.reviewed;
  guide?.controls();
}
export function manageAssistants() {
  guide?.openAccounts();
}
const question = (task = $('#task').value, packet = guide?.current()) =>
  ['readonly', 'plan'].includes(settingsPanel?.get().mode) ||
  (packet?.brief?.readOnly ?? readOnlyRequest(task));
const sendOptions = () => settingsPanel.get();
const msg = (text) => {
  const details = $('#chat-context-dialog').open;
  $('#desk-message').textContent = details ? '' : text;
  $('#context-message').textContent = details ? text : '';
};
const prettyBytes = (b) =>
  b < 1024
    ? b + ' B'
    : b < 1048576
      ? (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KiB'
      : (b / 1048576).toFixed(1) + ' MiB';
const reviewRoutes = new Set([
  'pick',
  'releasePicks',
  'changes',
  'change',
  'previewTask',
  'prepareTask',
  'resolveSourceChoice',
  'chatSend',
  'chatState',
  'chatSource',
  'securityReport',
  'chatDecision',
  'chatStop',
  'reference',
  'requestHistory',
  'removeRequest',
  'requestIdeas',
  'referencePreview',
  'ask',
  'answerState',
  'stopAnswer',
  'beginCheck',
  'checkResult',
  'dismissCheck',
  'refreshCapture',
  'versions',
  'versionCheckpoint',
  'versionDiff',
  'versionCompare',
  'versionState',
  'versionStop',
  'versionLaunch',
  'versionRows',
  'versionInput',
  'versionReviewed',
  'versionRestorePlan',
  'versionRestoreApply',
]);
export async function desktopCall(method, args = {}) {
  if (reviewRoutes.has(method)) {
    const res = await fetch('/studio-api/review/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tracecode-studio': '1' },
      body: JSON.stringify(args),
    });
    const value = await res.json();
    if (!res.ok) throw new Error(value.error ?? 'Could not complete the project review.');
    return value;
  }
  if (method === 'callDefaults') return nativeCall('preference', { callSettings: args });
  if (method === 'copyPacket') {
    if (args.text.length <= 4096) return nativeCall('copyPrompt', args);
    if (!navigator.clipboard?.writeText) throw new Error('Select the prepared request and copy it.');
    return navigator.clipboard.writeText(args.text);
  }
  return nativeCall(method, args);
}
function nativeCall(method, args = {}) {
  const id = ++next;
  if (
    method === 'select' &&
    args.selection?.kind === 'group' &&
    JSON.stringify({ id, method, args }).length > 19 * 1024 * 1024
  )
    return Promise.reject(
      Error(
        'The selected evidence exceeds the desktop request size. Split these selections across two requests.',
      ),
    );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => {
        pending.delete(id);
        reject(new Error('The desktop action timed out.'));
      },
      ['start', 'attach', 'end'].includes(method) ? 300000 : 45000,
    );
    pending.set(id, { resolve, reject, timer });
    bridge.postMessage({ id, method, args });
  });
}
const call = desktopCall;
function invalidatePreview() {
  previewVersion++;
  previewCopy = '';
  previewWorkflow = undefined;
  $('#request-preview').hidden = true;
  $('#request-text').textContent = '';
}
function deliver(e) {
  if (e.event === 'output') {
    term?.write(e.data);
    return;
  }
  if (e.event === 'exit') {
    session = null;
    term?.reset();
    if ($('#chat-login').open) $('#chat-login').close();
    msg(sessionOutcome(e, true).detail);
    controls();
    $('#refresh-clients').click();
  }
}
bridge?.addEventListener('message', (event) => {
  const data = event.data;
  if (data.event) {
    if (session?.id === data.session) deliver(data);
    else if (starting && pendingBytes < 262144) {
      preOutput.push(data);
      pendingBytes += data.data?.length ?? 0;
    }
    return;
  }
  const p = pending.get(data.id);
  if (!p) return;
  pending.delete(data.id);
  clearTimeout(p.timer);
  data.error ? p.reject(new Error(data.error)) : p.resolve(data.value);
});
const guarded =
  (fn) =>
  async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      msg(e.message);
    }
  };
export function setSelectionSurface(surface) {
  selectionSurface = surface;
  updateChooser();
}
function updateChooser() {
  const choose = $('#choose-context');
  choose.hidden = !project || !selectionSurface;
  if (choose.hidden) return;
  const title =
    selectionSurface === 'preview'
      ? selection
        ? 'Choose more in preview'
        : 'Choose in preview'
      : selectionSurface === 'endpoint'
        ? 'Choose an endpoint'
        : 'Choose a table';
  if (choose.textContent.trim() !== title)
    choose.replaceChildren(glyph('location'), document.createTextNode(title));
}
function controls() {
  const c = clients.find((c) => c.id === $('#client').value),
    active = !!chat?.busy();
  $('#chat-home').hidden = !project;
  $('#task-form').hidden = !project;
  $('#chat-selection-line').hidden = !selection;
  updateChooser();
  $('#add-project-files').hidden = !project;
  $('#client').disabled = starting || handingOff || !!session;
  $('#send-summary').textContent =
    (settingsPanel?.summary() || '').replace(/^Client defaults$/, 'Model and reasoning') ||
    'Model and reasoning';
  $('#client-state').textContent = c?.available
    ? (c.signedIn === true ? 'Signed in' : c.signedIn === false ? 'Ready to sign in' : 'Installed') +
      ' · ' +
      c.version
    : (c?.issue ?? (clients.length ? 'Client not found' : 'Finding local clients…'));
  $('#client-install').hidden = !c || c.available;
  if (c) $('#client-install').href = c.site;
  $('#sign-in').hidden = !!c?.signedIn;
  $('#sign-in').disabled = !c?.available || !!session || starting;
  const prepared = guide?.current();
  const unresolved =
    !!(prepared?.continuity?.items?.some((i) => i.unresolved) || prepared?.brief?.wordingChoice) &&
    !question();
  $('#start-task').disabled =
    unresolved ||
    !project ||
    !$('#task').value.trim() ||
    !c?.available ||
    active ||
    !!session ||
    starting ||
    handingOff ||
    !!guide?.busyImage() ||
    !settingsPanel?.valid();
  $('#start-task').hidden = active;
  const hint = unresolved
    ? 'Choose a location to send'
    : $('#task').value.trim() && question()
      ? 'Answer only · Enter to send'
      : 'Enter to send';
  if ($('#chat-key').textContent !== hint) $('#chat-key').textContent = hint;
  $('#preview-task').disabled = !project || !$('#task').value.trim() || starting || handingOff;
  $('#call-options').hidden = !project;
  settingsPanel?.lock(starting || handingOff);
  $('[data-desk="editor"]').disabled = !editor;
  $('#save-file').disabled = !window.tracecodeDirty;
  guide?.controls();
}
function renderPacket() {
  drawSelectedItems();
  const evidence = guide?.current() ?? packet;
  const body = $('#packet-body');
  body.replaceChildren();
  if (selection && !evidence) {
    const label =
      selectionHint?.label ??
      selection.file ??
      (selection.kind === 'relation' ? 'Database relation' : 'Recorded interaction');
    $('#selection-title').textContent = label;
    $('#selection-metrics').textContent = sourceError
      ? 'Source needs attention'
      : 'Checking the selected source…';
    const waiting = el('div', 'packet-empty');
    waiting.append(
      el('h3', '', sourceError ? 'Source unavailable' : 'Preparing source'),
      el('p', '', sourceError || 'Matching the selected item to its captured lines.'),
    );
    if (sourceError)
      waiting.append(
        button(
          'Retry source lookup',
          () => void selectCode(selection, selectionHint, false),
          'text-act',
        ),
      );
    body.append(waiting);
    return;
  }
  if (!evidence) {
    $('#selection-title').textContent = 'Search this project';
    $('#selection-metrics').textContent = 'Only relevant source excerpts are prepared.';
    return;
  }
  const m = evidence.metrics;
  $('#selection-title').textContent = selection
    ? selectionHint?.label || evidence.title
    : 'Search this project';
  $('#selection-metrics').textContent =
    sourceAmount(m) +
    ' · ' +
    prettyBytes(m.bytes) +
    ' prepared' +
    (selectionHint?.evidence
      ? ' · ' +
        ({
          recorded: 'Prior interaction included',
          workflow: 'Recorded workflow',
          binding: 'Live Python binding',
          template: 'Matched template markup',
          diagnostic: 'Reported source location',
          styleRule: 'Authored stylesheet rule',
          source: 'Component source',
          ancestor: 'Enclosing component source',
          sourceLine: 'Selected line',
          wholeFile: 'Whole file',
          visualFile: 'Captured media',
          fileReference: 'File reference',
          catalog: 'Database catalog',
        }[selectionHint.evidence] ?? '')
      : '');
  const head = el('div', 'packet-head');
  head.append(
    el('h3', '', 'Source ranges'),
    el(
      'span',
      '',
      m.files +
        ' ' +
        (m.files === 1 ? 'file' : 'files') +
        ' · ' +
        m.identifiedLines +
        ' identified lines',
    ),
  );
  body.append(head);
  const ul = el('ul', 'packet-ranges');
  const byFile = new Map();
  for (const range of evidence.ledger) {
    if (!byFile.has(range.file)) byFile.set(range.file, []);
    byFile.get(range.file).push(range);
  }
  const groups = [...byFile.values()];
  function row(r, primary) {
    const item = el('div', 'range-row');
    const label = r.reasons[0],
      layer = label.match(/^Observed (\w+)/)?.[1];
    const names = {
      ui: 'Interface code',
      server: 'Backend code',
      middleware: 'Middleware',
      database: 'Database operation',
      http: 'Request',
      external: 'External call',
    };
    const why = el('small', '', layer ? (names[layer] ?? 'Recorded operation') : label);
    why.title = r.reasons.join('\n');
    const lines = r.first === r.last ? 'L' + r.first : 'L' + r.first + '–' + r.last;
    item.append(
      button(
        (primary ? r.file + ' · ' : '') + lines,
        () => void openEditor(r.file, r.anchors[0], true, r.hash),
        'text-act',
      ),
      why,
    );
    return item;
  }
  let shown = 0;
  function nextPage() {
    for (const ranges of groups.slice(shown, shown + 30)) {
      const li = el('li', 'packet-file');
      li.append(row(ranges[0], true));
      if (ranges.length > 1) {
        const more = el('details', 'other-lines');
        more.append(
          el(
            'summary',
            '',
            ranges.length -
              1 +
              (ranges.length === 2 ? ' more range' : ' more ranges') +
              ' in this file',
          ),
        );
        for (const r of ranges.slice(1)) more.append(row(r, false));
        li.append(more);
      }
      ul.append(li);
    }
    shown += 30;
    more.hidden = shown >= groups.length;
  }
  const more = button('More files', nextPage, 'text-act');
  nextPage();
  body.append(ul, more);
  for (const n of evidence.notes) body.append(el('p', 'packet-note', n));
  const detail = el('details', 'packet-details'),
    summary = el('summary', '', 'Read the inline packet');
  const code = el('pre', '', evidence.content);
  code.tabIndex = 0;
  detail.append(summary, code);
  if (!evidence.ledger.length) detail.open = true;
  body.append(detail);
}
export function leaveProject() {
  if (chat?.busy() && !window.confirm('Stop the current reply and change projects?')) return false;
  return discardDraft();
}
export function selectedItems() {
  if (!selection) return [];
  if (selection.kind === 'group') return selectionHint?.members ?? selection.items;
  const h = selectionHint ?? {};
  return [
    {
      selection,
      pickId: h.pickId,
      elementKey: h.elementKey,
      documentId: h.documentId,
      ...(h.batch && { batch: h.batch }),
      run: h.run,
      evidence: h.evidence,
      location: h.location,
      label: h.label ?? packet?.title ?? selection.file ?? selection.kind,
    },
  ];
}
// Release only receipts that belonged to the discarded selection. Other visits
// and already prepared requests own their own evidence.
export async function releaseUnusedPicks(projectId, previous, retained = []) {
  const keep = new Set(retained.map((item) => item.pickId));
  const ids = [...new Set(previous.map((item) => item.pickId).filter((id) => id && !keep.has(id)))];
  for (let i = 0; i < ids.length; i += 256) {
    try {
      await call('releasePicks', { project: projectId, ids: ids.slice(i, i + 256) });
    } catch {
      return;
    } // Project teardown also clears its entire measurement store.
  }
}
export function useItems(input, keepDraft = true, focus = true) {
  const items = normalizeBatches(input);
  if (!items.length) {
    $('#clear-context').click();
    return;
  }
  if (items.length === 1 && !items[0].batch) {
    const { selection: leaf, ...hint } = items[0];
    return selectCode(leaf, { ...hint, keepDraft }, focus);
  }
  const group = {
    kind: 'group',
    items: items.map(({ selection, label, pickId, batch }) => ({
      selection,
      label,
      pickId,
      ...(batch && { batch }),
    })),
  };
  return selectCode(
    group,
    {
      label: draftLabel(items),
      members: items,
      keepDraft,
    },
    focus,
  );
}
function drawSelectedItems() {
  const list = $('#chosen-items'),
    summary = $('#draft-attachments'),
    items = selectedItems(),
    movements = (guide?.current() ?? packet)?.continuity?.items ?? [],
    stamp = JSON.stringify([
      project,
      items.map((i) => [i.selection, i.label, i.pickId, i.batch, i.location]),
      movements.map((i) => [i.index, i.current, i.unresolved]),
    ]);
  if (list.dataset.stamp === stamp) return;
  list.dataset.stamp = stamp;
  const clear = $('#clear-context');
  const multi = items.length > 1 || !!items[0]?.batch;
  $('#edit-preview-item').hidden = multi || !items[0]?.elementKey;
  clear.setAttribute('aria-label', multi ? 'Clear all selections' : 'Remove selection');
  clear.title = clear.getAttribute('aria-label');
  clear.textContent = multi ? 'Clear all' : '×';
  $('#chat-selection-line').classList.toggle('multiple-attachments', multi);
  const focused = document.activeElement;
  const focusList = list.contains(focused) ? list : summary.contains(focused) ? summary : null;
  const focusId = focusList && focused.dataset.attachmentAction;
  const focusIndex = focusList ? [...focusList.querySelectorAll('button')].indexOf(focused) : -1;
  list.replaceChildren();
  summary.replaceChildren();
  list.hidden = summary.hidden = !multi;
  if (!multi) {
    if (focusList)
      (focusList === list ? $('#chat-close-context') : $('#task')).focus({ preventScroll: true });
    return;
  }
  const groups = attachmentGroups(items),
    movement = new Map(movements.map((i) => [i.index, i]));
  function removeButton(indices, name) {
    const keys = new Set(indices.map((i) => membershipKey(items[i])));
    const remove = button(
      '×',
      () =>
        void useItems(
          selectedItems().filter((i) => !keys.has(membershipKey(i))),
          true,
          false,
        ),
      'pick-remove',
    );
    remove.setAttribute('aria-label', 'Remove ' + name);
    remove.title = remove.getAttribute('aria-label');
    remove.dataset.attachmentAction =
      'remove:' + membershipKey(items[indices[0]]) + ':' + indices.length;
    return remove;
  }
  function leaf(index) {
    const item = items[index],
      row = el('li'),
      words = el('div');
    row.dataset.selectedLeaf = '';
    words.append(el('strong', '', item.label));
    const moved = movement.get(index);
    const src =
      moved?.current ?? item.location ?? (item.selection.kind === 'source' ? item.selection : null);
    if (moved?.unresolved) words.append(el('small', '', 'Choose its current location'));
    else if (src) {
      const link = button(
        src.file + ' · L' + src.line + (src.column > 1 ? ':' + src.column : ''),
        () =>
          moved?.current || item.selection.origin === 'located'
            ? void openEditor(src.file, src.line, true, src.hash ?? item.selection.workingHash)
            : showItemSource(src.file, src.line),
        'chosen-source',
      );
      link.setAttribute(
        'aria-label',
        'Open source for ' + item.label + ' at ' + src.file + ' line ' + src.line,
      );
      link.dataset.attachmentAction = 'open:' + membershipKey(item);
      words.append(link);
    }
    row.append(words);
    if (item.elementKey && !item.batch)
      row.append(button('Edit item', () => editPreview([item]), 'text-act'));
    row.append(removeButton([index], item.label));
    return row;
  }
  const labels = {
    file: 'File',
    relation: 'Database relation',
    endpoint: 'Endpoint',
    interaction: 'Recorded interaction',
    control: 'Preview control',
    source: 'Source',
  };
  for (const group of groups) {
    const { kind, indexes } = group,
      first = items[indexes[0]],
      batch = kind === 'group';
    const name = batch ? 'Preview group ' + group.number : first.label;
    const count = first.selection.traceIds?.length ?? 0;
    const caption = batch
      ? indexes.length +
        (indexes.length === 1 ? ' item · ' : ' items · ') +
        indexes
          .slice(0, 3)
          .map((i) => items[i].label)
          .join(', ') +
        (indexes.length > 3 ? '…' : '')
      : kind === 'workflow'
        ? 'Workflow · ' + count + (count === 1 ? ' step' : ' steps')
        : first.elementKey
          ? 'Preview item'
          : (labels[first.selection.kind] ?? 'Selected item');
    const chip = el('li'),
      words = button(
        '',
        () => {
          $('#selection-title').click();
          const target = list.children[groups.indexOf(group)];
          target?.focus({ preventScroll: true });
          target?.scrollIntoView({ block: 'nearest' });
        },
        'attachment-words',
      );
    words.setAttribute('aria-label', 'Review ' + name);
    words.title = batch ? name + ' · ' + caption : name;
    words.append(el('strong', '', name), el('small', '', caption));
    chip.append(
      glyph(
        batch
          ? 'layers'
          : kind === 'workflow'
            ? 'route'
            : first.selection.kind === 'file'
              ? 'file'
              : 'location',
      ),
      words,
      removeButton(indexes, name),
    );
    chip.dataset.attachmentKind = kind;
    summary.append(chip);
    let row;
    if (batch) {
      row = el('li', 'chosen-group');
      const header = el('div', 'chosen-group-heading'),
        nested = el('ul');
      header.append(
        glyph('layers'),
        el('strong', '', name + ' · ' + indexes.length + (indexes.length === 1 ? ' item' : ' items')),
        button('Edit group', () => editPreview(indexes.map((i) => items[i])), 'text-act edit-group'),
        removeButton(indexes, name),
      );
      nested.setAttribute('aria-label', name);
      for (const index of indexes) nested.append(leaf(index));
      row.append(header, nested);
    } else row = leaf(indexes[0]);
    row.dataset.attachmentKind = kind;
    row.tabIndex = -1;
    list.append(row);
  }
  if (focusList && focusId) {
    const actions = [...focusList.querySelectorAll('button')];
    (
      actions.find((b) => b.dataset.attachmentAction === focusId) ??
      actions[Math.min(focusIndex, actions.length - 1)]
    )?.focus({ preventScroll: true });
  }
}
export function currentSelection() {
  return selection;
}
export function captureDraft() {
  return {
    task: $('#task').value,
    extra: guide?.saved(),
    items: selectedItems().map(
      ({ selection, label, location, evidence, batch, elementKey, documentId, run }) => ({
        ...(documentId && { documentId }),
        ...(run && { run }),
        ...(elementKey && { elementKey }),
        ...(batch && { batch }),
        selection,
        label,
        location,
        evidence,
      }),
    ),
  };
}
export async function resumeDraft(draft) {
  $('#task').value = draft.task;
  guide?.reset(draft.extra);
  if (draft.items.length) await useItems(draft.items, true, false);
  $('#task').dispatchEvent(new Event('input'));
}
export function hasCodingSession() {
  return !!session || !!chat?.busy();
}
export function discardDraft() {
  return !window.tracecodeDirty || window.confirm('Discard your unsaved source edit?');
}
export function projectChanged(id, workbench) {
  projectWorkbench = workbench;
  if (!desktop || id === project) return;
  for (const key of [
    '#chat-context-dialog',
    '#chat-options',
    '#chat-media-dialog',
    '#chat-source-dialog',
  ])
    if ($(key).open) $(key).close();
  project = id;
  drafts.clear();
  selectionHint = null;
  invalidatePreview();
  request++;
  opening++;
  selection = null;
  packet = null;
  editor = null;
  window.tracecodeDirty = false;
  $('#task').value = '';
  guide?.resetProject();
  lastResult = null;
  chat?.use(id, $('#client').value);
  $('#working-text').value = '';
  $('#checkout-path').textContent = '';
  $('#checkout-full').textContent = '';
  $('#checkout-location').hidden = true;
  $('#checkout-location').open = false;
  $('#file-diff').hidden = true;
  msg('');
  renderPacket();
  controls();
  chooseView('packet');
  if (id)
    void call('checkout', { project: id })
      .then((v) => {
        if (project === id) {
          if (v.pendingReview && !session && !starting && !lastResult) {
            lastResult = v.pendingReview;
            controls();
          }
          if (v.versionNotice) msg(v.versionNotice);
          const parts = v.folder.split(/[\\/]/).filter(Boolean);
          $('#checkout-path').textContent = 'Working folder · ' + parts.slice(-2).join(' / ');
          $('#checkout-full').textContent = v.folder;
          $('#checkout-location').hidden = false;
        }
      })
      .catch((e) => msg(e.message));
}
export async function selectCode(raw, hint, focus = true) {
  const number = ++request;
  void releaseUnusedPicks(project, selectedItems(), raw.kind === 'group' ? raw.items : [hint ?? {}]);
  sourceError = null;
  const key = JSON.stringify(raw),
    old = JSON.stringify(selection);
  if (old !== key) {
    if (selection) {
      drafts.delete(old);
      drafts.set(old, { task: $('#task').value, extra: guide?.saved() });
      if (drafts.size > 20) drafts.delete(drafts.keys().next().value);
    }
    const remembered = drafts.get(key);
    const sameDraft = guide?.saved();
    $('#task').value = hint?.keepDraft
      ? $('#task').value
      : (remembered?.task ?? (selection ? '' : $('#task').value));
    guide?.reset(hint?.keepDraft ? sameDraft : (remembered?.extra ?? (selection ? null : sameDraft)));
    selectionHint = hint ?? null;
  } else if (hint) selectionHint = hint;
  invalidatePreview();
  selection = raw;
  packet = null;
  renderPacket();
  controls();
  chooseView('packet');
  if (focus) $('#task').focus({ preventScroll: true });
  msg('Resolving related source…');
  try {
    const result = await call('select', {
      project,
      selection: raw,
    });
    if (number !== request) return;
    packet = result;
    guide?.schedule(0);
    renderPacket();
    controls();
    msg('');
  } catch (e) {
    if (number === request) {
      sourceError = e.message;
      renderPacket();
      msg(e.message);
    }
  }
}
function chooseView(name) {
  view = name;
  for (const b of document.querySelectorAll('[data-desk]')) {
    const active = b.dataset.desk === name;
    $('#desk-' + b.dataset.desk).hidden = !active;
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  guide?.controls();
  if (name === 'editor' && !$('#chat-context-dialog').open) $('#chat-context-dialog').showModal();
}
async function openEditor(file, line = 1, show = true, expectedHash) {
  if (editor?.file === file && window.tracecodeDirty) {
    if (show) chooseView('editor');
    return;
  }
  if (!discardDraft()) return;
  const rev = ++opening,
    id = project;
  try {
    const result = await call('file', { project: id, file, expectedHash });
    if (rev !== opening || id !== project) return;
    editor = { ...result, line };
    window.tracecodeDirty = false;
    const input = $('#working-text');
    input.value = result.text;
    $('#editor-name').textContent = file + ' · L' + line;
    $('#file-diff').hidden = true;
    if (show) {
      chooseView('editor');
      const offset = input.value
        .split('\n')
        .slice(0, Math.max(0, line - 1))
        .reduce((n, s) => n + s.length + 1, 0);
      input.focus();
      input.setSelectionRange(
        offset,
        Math.min(
          input.value.length,
          input.value.indexOf('\n', offset) === -1
            ? input.value.length
            : input.value.indexOf('\n', offset),
        ),
      );
      input.scrollTop = Math.max(0, (line - 4) * parseFloat(getComputedStyle(input).lineHeight));
    }
    controls();
  } catch (e) {
    msg(e.message);
  }
}
let saving = false;
async function save() {
  if (!editor || !window.tracecodeDirty || saving) return;
  saving = true;
  const saved = editor,
    text = $('#working-text').value;
  try {
    const outcome = await call('save', { project, file: editor.file, hash: editor.hash, text });
    if (editor !== saved) return;
    editor.hash = outcome.hash;
    editor.text = text;
    window.tracecodeDirty = $('#working-text').value !== text;
    msg('Saved to the working folder. Review changes to check the edited feature.');
    controls();
  } catch (e) {
    msg(e.message);
  } finally {
    saving = false;
  }
}
function resize() {
  if (
    !fit ||
    !term ||
    $('#coding').hidden ||
    !$('#chat-login').open ||
    !$('#terminal-host').clientWidth
  )
    return;
  const dims = fit.proposeDimensions();
  if (!dims || dims.cols < 20 || dims.rows < 5) return;
  fit.fit();
  if (session)
    void call('resize', { session: session.id, cols: term.cols, rows: term.rows }).catch(() => {});
}
async function terminal() {
  if (term) return;
  loadingTerminal ??= (async () => {
    const link = el('link');
    link.rel = 'stylesheet';
    link.href = '/studio/terminal.css';
    const css = new Promise((resolve, reject) => {
      link.onload = resolve;
      link.onerror = () => reject(new Error('Terminal styles unavailable.'));
    });
    document.head.append(link);
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import('./terminal.mjs'),
      import('./fit.mjs'),
      css,
      document.fonts.ready,
    ]);
    term = new Terminal({
      fontFamily: '"IBM Plex Mono", Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.18,
      scrollback: 2500,
      cursorBlink: true,
      screenReaderMode: true,
      theme: {
        background: '#19231f',
        foreground: '#f1f3e9',
        cursor: '#eacda3',
        selectionBackground: '#536753',
        black: '#19231f',
        red: '#ff9d83',
        green: '#a2d7a5',
        yellow: '#efcc8c',
        blue: '#9db8ff',
        magenta: '#dab1f1',
        cyan: '#a2dcd4',
        white: '#f1f3e9',
      },
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open($('#terminal-host'));
    term.onData((data) => {
      if (session) void call('input', { session: session.id, data }).catch((e) => msg(e.message));
    });
    new ResizeObserver(() => resize()).observe($('#terminal-host'));
  })();
  try {
    await loadingTerminal;
  } catch (e) {
    loadingTerminal = null;
    throw e;
  }
}
async function dispatch(mode) {
  if (starting || handingOff) return;
  if (mode === 'login') {
    if (session) return;
    starting = true;
    preOutput = [];
    pendingBytes = 0;
    controls();
    try {
      for (const id of ['#chat-options', '#connections-dialog']) if ($(id).open) $(id).close();
      $('#chat-login').showModal();
      await terminal();
      term.reset();
      session = await call('login', { provider: $('#client').value, cols: term.cols, rows: term.rows });
      if (!$('#chat-login').open) {
        await call('end', { session: session.id });
        return;
      }
      for (const e of preOutput) if (e.session === session?.id) deliver(e);
      term.focus();
      resize();
    } catch (e) {
      if ($('#chat-login').open) $('#chat-login').close();
      throw e;
    } finally {
      starting = false;
      preOutput = [];
      pendingBytes = 0;
      controls();
    }
    return;
  }
  if (chat.busy()) return;
  const p = project,
    client = $('#client').value,
    task = $('#task').value.trim();
  if (!task) return;
  handingOff = true;
  controls();
  try {
    const prepared = await guide.prepare(!!requestAccess(task).repeat);
    if (project !== p || client !== $('#client').value || task !== $('#task').value.trim())
      throw Error('Your draft changed. Send the updated message.');
    if (
      !question(task, prepared) &&
      (prepared.continuity?.items?.some((i) => i.unresolved) || prepared.brief?.wordingChoice)
    ) {
      $('#wording-options button')?.focus();
      msg(
        prepared.brief?.wordingChoice
          ? 'Choose the screen you want to change.'
          : 'Choose the current location or remove that item before sending the change.',
      );
      return;
    }
    const sent = await chat.send({
      project: p,
      provider: client,
      task,
      revision: prepared.id,
      settings: sendOptions(),
    });
    if (sent && p === project && task === $('#task').value.trim()) {
      $('#task').value = '';
      $('#task').style.height = '';
      guide.reset();
      guide.schedule(0);
      invalidatePreview();
      msg('');
      $('#task').focus();
    }
  } finally {
    handingOff = false;
    controls();
  }
}
let lastClient, lastLive;
async function syncSettings() {
  if (!settingsPanel) return;
  const client = clients.find((c) => c.id === $('#client').value),
    live = null;
  if (lastClient === client && lastLive === live) return;
  lastClient = client;
  lastLive = live;
  await settingsPanel.use(client, live);
}
export function initializeDesk(
  browseFiles,
  reviewChanges,
  navigateDesk,
  navigateSource,
  collectEvidence,
  enterProjectDesk,
  navigateAdjustment,
  editSelectedPreview,
) {
  if (!desktop) return;
  const stylesheet = el('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '/studio/coding.css';
  const conversation = document.createElement('link');
  conversation.rel = 'stylesheet';
  conversation.href = '/studio/conversation.css';
  document.head.append(stylesheet, conversation);
  reviewSession = reviewChanges;
  followUpSession = navigateAdjustment || adjustRequest;
  showFiles = browseFiles;
  editPreview = editSelectedPreview;
  $('#edit-preview-item').onclick = () => editPreview(selectedItems());
  showItemSource = (...args) => {
    if ($('#chat-context-dialog').open) $('#chat-context-dialog').close();
    return navigateSource(...args);
  };
  settingsPanel = createCallSettings(
    call,
    () => {
      if (previewWorkflow && previewWorkflow !== (question() ? 'question' : 'change'))
        invalidatePreview();
      controls();
    },
    msg,
  );
  chat = createChatView({
    call,
    state: () => ({ provider: $('#client').value }),
    openSource: navigateSource,
    review: reviewChanges,
    changed: controls,
    notice: msg,
  });
  const options = () => {
    if (!$('#chat-options').open) $('#chat-options').showModal();
  };
  $('#chat-provider').onclick = options;
  $('#send-settings').onclick = () => {
    options();
    $('#call-options').open = true;
  };
  $('#chat-close-options').onclick = () => $('#chat-options').close();
  const details = () => {
    if (!$('#chat-context-dialog').open) $('#chat-context-dialog').showModal();
    guide?.inspect();
  };
  $('#chat-context-details').onclick = details;
  $('#selection-title').onclick = () => {
    details();
    $('#chat-context-dialog').scrollTop = 0;
  };
  $('#chat-close-context').onclick = () => $('#chat-context-dialog').close();
  const menu = $('#chat-add-menu');
  menu.addEventListener('toggle', () => {
    if (menu.matches(':popover-open')) {
      const a = $('#chat-add').getBoundingClientRect();
      menu.style.left = Math.max(8, a.left) + 'px';
      menu.style.top = Math.max(8, a.top - menu.offsetHeight - 8) + 'px';
    }
  });
  menu.addEventListener('click', (e) => {
    if (e.target.closest('button') && menu.matches(':popover-open')) menu.hidePopover();
  });
  $('#chat-login').addEventListener('cancel', (e) => {
    if (session) {
      e.preventDefault();
      $('#end-session').click();
    }
  });
  guide = createAssistantDesk({
    enterProjectDesk,
    openSource: (file, line, column) => {
      if ($('#chat-context-dialog').open) $('#chat-context-dialog').close();
      navigateSource(file, line, column);
    },
    collectEvidence: (width) => {
      if ($('#chat-context-dialog').open) $('#chat-context-dialog').close();
      return collectEvidence(width);
    },
    call,
    state: () => ({
      project,
      workbench: projectWorkbench,
      selection,
      hint: selectionHint,
      client: $('#client').value,
      session,
      view,
      starting: starting || handingOff,
      preview: !!document.querySelector('#application-frame'),
      clients,
      result: session?.result ?? lastResult,
    }),
    changed: () => {
      renderPacket();
      controls();
    },
    invalidate: invalidatePreview,
    notify: msg,
    onAccount: (id) => {
      if (session) return;
      $('#client').value = id;
      $('#client').dispatchEvent(new Event('change'));
    },
    onLogin: async (id) => {
      if (session) return;
      navigateDesk();
      $('#client').value = id;
      $('#client').dispatchEvent(new Event('change'));
      await guarded(() => dispatch('login'))();
    },
    onRefresh: () => $('#refresh-clients').click(),
    onResolveLocation: async (revision, index, option) => {
      const items = [...selectedItems()],
        id = project,
        key = JSON.stringify(selection);
      if (!items[index]) return;
      if (option === null) items.splice(index, 1);
      else {
        const leaf = await call('resolveSourceChoice', {
          project: id,
          revision,
          member: index,
          option,
        });
        if (project !== id || JSON.stringify(selection) !== key || guide.current()?.id !== revision)
          return;
        items[index] = {
          selection: leaf,
          label: items[index].label,
          ...(items[index].batch && { batch: items[index].batch }),
          evidence: 'sourceLine',
          location: { file: leaf.file, line: leaf.line, column: leaf.column, hash: leaf.workingHash },
        };
      }
      await useItems(items, true);
    },
    onChooseWording: async (revision, option, label) => {
      const id = project;
      const leaf = await call('resolveSourceChoice', {
        project: id,
        revision,
        kind: 'wording',
        option,
      });
      if (project !== id || guide.current()?.id !== revision) return;
      return selectCode(leaf, { label, evidence: 'sourceLine', keepDraft: true });
    },
    onIdea: async (idea, starter) => {
      const task = starter ? idea.task : $('#task').value,
        extra = guide.saved();
      const selecting = selectCode(
        idea.selection,
        {
          label: idea.label,
          evidence:
            idea.selection.kind === 'interaction'
              ? 'recorded'
              : idea.selection.kind === 'source'
                ? 'sourceLine'
                : 'catalog',
        },
        false,
      );
      if (JSON.stringify(selection) !== JSON.stringify(idea.selection)) return;
      $('#task').value = task;
      guide.reset(extra);
      guide.schedule(0);
      $('#task').focus();
      await selecting;
    },
    onRestore: (row) => {
      $('#task').value = row.task;
      guide.reset({ outcome: row.outcome });
      guide.schedule(0);
      chooseView('packet');
      $('#task').focus();
    },
  });
  $('#clear-context').onclick = () => {
    void releaseUnusedPicks(project, selectedItems());
    request++;
    invalidatePreview();
    selection = null;
    selectionHint = null;
    packet = null;
    sourceError = null;
    guide.schedule(0);
    renderPacket();
    controls();
    $('#task').focus();
  };
  $('#accounts').hidden = false;
  $('[data-tab="coding"]').hidden = false;
  let preferenceRevision = 0;
  const refresh = guarded(async (reload = false) => {
    const before = preferenceRevision;
    const initial = !clients.length;
    const [detected, pref] = await Promise.all([
      call('clients', { refresh: reload }),
      call('preference'),
    ]);
    clients = detected.clients;
    if (initial && preferenceRevision === before) {
      const choice =
        clients.find((c) => c.available && c.id === pref.provider) ??
        clients.find((c) => c.signedIn) ??
        clients.find((c) => c.available);
      if (choice) $('#client').value = choice.id;
    }
    chat.use(project, $('#client').value);
    await syncSettings();
    controls();
  });
  $('#refresh-clients').onclick = () => refresh(true);
  $('#client').onchange = () => {
    preferenceRevision++;
    chat.use(project, $('#client').value);
    guide.schedule(0);
    invalidatePreview();
    void syncSettings();
    controls();
    void call('preference', { provider: $('#client').value }).catch((e) => msg(e.message));
  };
  $('#task').oninput = () => {
    const field = $('#task');
    field.style.height = 'auto';
    field.style.height = Math.min(field.scrollHeight, 150) + 'px';
    guide.schedule();
    controls();
  };
  $('#task').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (!$('#start-task').disabled) $('#task-form').requestSubmit();
    }
  };
  $('#preview-task').onclick = guarded(async () => {
    const current = ++previewVersion;
    const activePacket = await guide.prepare();
    if (current !== previewVersion) return;
    const workflow = question($('#task').value, activePacket) ? 'question' : 'change';
    previewWorkflow = workflow;
    const value = await call('previewTask', {
      project,
      revision: activePacket.id,
      workflow,

      provider: $('#client').value,
      task: $('#task').value,
    });
    if (current !== previewVersion) return;
    previewCopy = value.copy;
    $('#request-text').textContent = value.text;
    $('#request-size').textContent =
      prettyBytes(value.bytes) +
      ' · task and selected evidence' +
      (value.escaped ? ' · terminal control characters are escaped when copied' : '');
    $('#request-preview').hidden = false;
    $('#close-request').focus();
  });
  $('#close-request').onclick = () => {
    invalidatePreview();
    $('#preview-task').focus();
  };
  $('#copy-request').onclick = guarded(async () => {
    try {
      await call('copyPacket', { text: previewCopy });
      msg('Request copied.');
    } catch {
      const pre = $('#request-text');
      pre.textContent = previewCopy;
      pre.focus();
      const range = document.createRange();
      range.selectNodeContents(pre);
      const selected = window.getSelection();
      selected.removeAllRanges();
      selected.addRange(range);
      msg('Request selected. Press ' + shortcut('C') + ' to copy.');
    }
  });
  $('#sign-in').onclick = guarded(() => dispatch('login'));
  $('#task-form').onsubmit = guarded(async (e) => {
    e.preventDefault();
    await dispatch('task');
  });
  $('#end-session').onclick = guarded(async () => {
    if (session) await call('end', { session: session.id });
    if ($('#chat-login').open) $('#chat-login').close();
  });
  $('#working-text').oninput = () => {
    window.tracecodeDirty = !!editor && $('#working-text').value !== editor.text;
    controls();
  };
  $('#working-text').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (window.tracecodeDirty) void save();
    }
  });
  $('#save-file').onclick = save;
  $('#compare-file').onclick = guarded(async () => {
    const old = editor;
    if (!old) return;
    const compared = await call('diff', {
      project,
      file: old.file,
      ...(window.tracecodeDirty ? { draft: $('#working-text').value } : {}),
    });
    if (editor !== old) return;
    const dom = $('#file-diff');
    dom.hidden = false;
    dom.textContent = compared.changed
      ? compared.diff + (compared.partial ? '\n… Difference limited.' : '')
      : 'The file matches the captured source.';
  });
  for (const b of document.querySelectorAll('[data-desk]'))
    b.onclick = () => chooseView(b.dataset.desk);
  window.addEventListener('beforeunload', (e) => {
    if (window.tracecodeDirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  renderPacket();
  controls();
  chooseView('packet');
  void refresh();
}
