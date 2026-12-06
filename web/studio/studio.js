import { applicationPicker } from './application-picker.js';
import { fileAttachment } from './file-visual.js';
import { sourceExplorer } from './source-explorer.js';
import { securityReview } from './security-review.js';
import { evidenceGroups } from './evidence-navigation.js';
import { mountPreviewPages } from './preview-pages.js';
import { interactionInspector } from './interaction-inspector.js';
import { fitEvidence, revealEvidence } from './evidence-space.js';
import { styleExplorer, reportedLocations } from './project-inspection.js';
import { createRecordingHistory } from './recordings.js';
import { createFletInspector } from './flet-inspector.js';
import { createPreviewEvents } from './preview-events.js';
import { createWorkflowRecorder } from './workflow-recorder.js';
import { createPreviewPicker } from './preview-picker.js';
import { attachmentKey, attachmentGroups, confirmPreviewSelection } from './selection-attachments.js';
import { el, button, table, glyph, markedLine, featureTitle, shortcut } from '/dom.js';
import { schemaView } from './schema.js';
const desktop = window.top === window && !!(window.tracecodeDesktop ?? window.chrome?.webview);
const {
  initializeDesk,
  adjustRequest,
  reviewedVersion,
  manageAssistants,
  visitDesk,
  projectChanged,
  selectCode,
  leaveProject,
  currentSelection,
  setSelectionSurface,
  selectedItems,
  releaseUnusedPicks,
  useItems,
  discardDraft,
  desktopCall,
  hasCodingSession,
  captureDraft,
  resumeDraft,
} = desktop ? await import('./coding.js') : {};
const $ = (s) => document.querySelector(s),
  welcome = $('#welcome'),
  project = $('#project'),
  feedback = $('#feedback'),
  select = $('#target'),
  work = $('#work'),
  plan = $('#plan'),
  files = $('#files');
let state = { project: null },
  view = 'work',
  activeTarget = '',
  projectId = '',
  surface = '',
  latestTrace = '',
  traceStamp = '',
  requestSeq = 0,
  renderSeq = 0,
  editing = false,
  busy = false,
  manualTrace = false,
  sourceChoice = null;
for (const place of document.querySelectorAll('[data-icon]')) {
  place.append(glyph(place.dataset.icon));
  if (place.closest('[data-tab]')) place.append(glyph(place.dataset.icon, true));
}
const traceNames = new Map();
let surfaceLocation = '';
const statusNames = {
  queued: 'Queued',
  scanning: 'Scanning for threats',
  provisioning: 'Provisioning runtime',
  preparing: 'Preparing workspace',
  installing: 'Installing dependencies',
  building: 'Building',
  starting: 'Starting',
  running: 'Running',
  completed: 'Completed',
  stopped: 'Stopped',
  failed: 'Launch failed',
  'checking-engine': 'Checking engine',
  'starting-services': 'Starting project services',
  'opening-database': 'Opening database',
  'choose-executable': 'Choose executable',
  inspectable: 'Source available',
};
const review = desktop
  ? (await import('./change-review.js')).createReview(
      desktopCall,
      replaceCapture,
      followupVersion,
      reviewedVersion,
    )
  : null;
function commitPreview(items, keepDraft, fromDesk, original, stay = false) {
  const current = selectedItems(),
    next = confirmPreviewSelection(original, items, current);
  void releaseUnusedPicks(projectId, items, [...current, ...next]);
  if (feedbackTimer) setFeedback('');
  if (!stay) {
    if (fromDesk) resumeDesk();
    else desk();
    returnFromSession();
  }
  void useItems(next, keepDraft, !stay);
  syncPreviewRequest();
}
// A choice finished in the separate session window brings TraceCode back to the front.
function returnFromSession() {
  if (previewPages?.handoff() && desktop) void desktopCall('activate').catch(() => {});
}
let previewPages;
const previewPeerOrigin = () => previewPages?.origin() ?? state.run?.preview;
const pickTool = createPreviewPicker({
  projectId: () => projectId,
  currentRun: () => state.run?.id,
  resolve: (a) => desktopCall('pick', a),
  release: releaseUnusedPicks,
  commit: commitPreview,
  returnToDesk: resumeDesk,
});
const fletInspector = createFletInspector({
  current: () => ({
    project: projectId,
    run: state.run?.id,
    origin: previewPeerOrigin(),
    frame: $('#application-frame'),
  }),
  release: releaseUnusedPicks,
  back: resumeDesk,
  commit: commitPreview,
});
let evidenceHidden = false,
  evidenceReturn = null;
const workflows = createWorkflowRecorder({
  current: () => ({
    project: view === 'work' && !editing ? projectId : null,
    activeWorkflow: state.run?.workflow,
    run: state.run?.id,
    origin: previewPeerOrigin(),
  }),
  inspect: (id) => {
    evidenceReturn = { project: projectId, trace: id };
    manualTrace = true;
    latestTrace = id;
    sourceChoice = null;
    setEvidence(true);
  },
  post: action,
  feedback: setFeedback,
  returnToDesk: resumeDesk,
  closeEvidence: () => setEvidence(false, false),
  flush: (run) => receivePreviewEvent.flush(run),
  attach: addItem,
});
const recordingHistory = createRecordingHistory({
  current: () =>
    state.project
      ? { id: projectId, rows: state.project.recordings ?? [], canInspect: !!state.run?.preview }
      : null,
  post: action,
  use: addItem,
  inspect: (id, place) => {
    view = 'work';
    apply(state);
    evidenceReturn = { project: projectId, ...place };
    manualTrace = true;
    latestTrace = id;
    sourceChoice = null;
    setEvidence(true);
  },
});
$('#desk-recordings').onclick = (e) => recordingHistory.open(e.currentTarget, true);
function startDraftEvidence(width) {
  if (!projectId || !state.run?.preview) return;
  $('[data-tab="work"]').click();
  const frame = $('#application-frame');
  if (!frame) return;
  if (width) {
    const size = Math.max(240, Math.min(1920, width));
    frame.style.maxWidth = size + 'px';
    frame.style.marginInline = 'auto';
    const top = frame.parentElement.querySelector('.sheet-head');
    let restore = $('#restore-preview-width');
    if (!restore) {
      restore = button(
        '',
        () => {
          frame.style.maxWidth = '';
          frame.style.marginInline = '';
          restore.remove();
        },
        'text-act',
      );
      restore.id = 'restore-preview-width';
      top.querySelector('.preview-tools').prepend(restore);
    }
    restore.textContent = 'Fit to window';
    restore.title = 'Currently inspecting at up to ' + size + ' CSS pixels';
    beginPicking({ keepDraft: true, fromDesk: true });
  } else {
    void workflows.start(true);
  }
}

function beginPicking(options = {}) {
  if (refreshingCapture) {
    deferredPick = { project: projectId, options };
    return;
  }
  const frame = $('#application-frame'),
    trigger = work.querySelector('.pick-item');
  if (!workflows.active() && frame && trigger && state.run?.preview) {
    pickTool.start(
      frame,
      trigger,
      { ...state.run, preview: previewPeerOrigin() },
      {
        ...options,
        ...(selected()?.legacyFlet && {
          renderer: 'flet',
          browse: (items, originalItems) =>
            fletInspector.open(trigger, { ...options, initialItems: items, originalItems }),
        }),
      },
    );
  }
}
function resumePicker() {
  if (!deferredPick || refreshingCapture) return;
  if (
    deferredPick.project !== projectId ||
    view !== 'work' ||
    editing ||
    document.querySelector('dialog[open]')
  ) {
    deferredPick = null;
    return;
  }
  if (
    state.run?.status !== 'running' ||
    !state.run.preview ||
    !work.querySelector('.pick-item') ||
    !$('#application-frame')
  )
    return;
  const { options } = deferredPick;
  deferredPick = null;
  beginPicking(options);
}
async function api(name, args = {}, method = 'GET') {
  const url = new URL('/studio-api/' + name, location.origin);
  const options = { method };
  if (method === 'POST') {
    options.headers = { 'content-type': 'application/json', 'x-tracecode-studio': '1' };
    options.body = JSON.stringify(args);
  } else for (const [k, v] of Object.entries(args)) if (v !== undefined) url.searchParams.set(k, v);
  const res = await fetch(url, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'Project request failed.');
  return data;
}
function action(name, args = {}) {
  return api(name, args, 'POST');
}
let feedbackTimer;
function setFeedback(text, transient = false) {
  clearTimeout(feedbackTimer);
  feedbackTimer = undefined;
  feedback.textContent = text;
  if (transient) feedbackTimer = setTimeout(() => setFeedback(''), 3500);
}
// Show opening feedback beside the control that can resolve it. Other views use the workspace status.
const openingNotice = $('#opening-notice');
function openingMessage(message, failed = false) {
  openingNotice.replaceChildren();
  if (!message) return;
  const limited = failed && /^The project exceeds the (?:snapshot|file) limit/i.test(message);
  const copy = el('div', 'opening-message');
  openingNotice.dataset.kind = failed ? 'issue' : 'pending';
  copy.append(
    el(
      'strong',
      '',
      limited ? 'Choose a smaller project folder' : failed ? 'Couldn’t open this project' : message,
    ),
  );
  if (limited) {
    copy.append(el('p', '', 'Select the folder that contains the application you want to run.'));
    const technical = el('details');
    technical.append(el('summary', '', 'Capture limits'), el('p', '', message));
    copy.append(technical);
  } else if (failed) copy.append(el('p', '', message));
  openingNotice.append(glyph(failed ? 'folder' : 'refresh'), copy);
}
async function changeProject(name, args, opened) {
  if (busy || (desktop && !leaveProject())) return;
  busy = true;
  requestSeq++;
  const controls = [
    ...document.querySelectorAll(
      '#welcome button, #accounts, #change, #studio-home, #close-project, #connection-open, #account-projects',
    ),
  ].filter((button) => !button.disabled);
  welcome.setAttribute('aria-busy', 'true');
  const openingHere = !welcome.hidden && name !== 'close';
  openingMessage(openingHere ? 'Opening project…' : '');
  setFeedback(openingHere ? '' : name === 'close' ? 'Closing project…' : 'Opening project…');
  for (const button of controls) button.disabled = true;
  try {
    let data;
    if (name === 'choose' && window.tracecodeDesktop?.chooseFolder) {
      const folder = await window.tracecodeDesktop.chooseFolder();
      data = folder ? await action('open', { path: folder }) : { cancelled: true };
    } else data = await action(name, args);
    if (!data.cancelled) {
      editing = false;
      apply(data);
      opened?.();
    }
    openingMessage('');
    setFeedback(data.cleanupNotice ?? '');
  } catch (e) {
    if (openingHere) openingMessage(e.message, true);
    else setFeedback(e.message);
    if (name === 'choose' || name === 'reopen') {
      if (accountLanding) {
        accountLanding = false;
        apply(state);
      }
      if (!openingHere || !/^The project exceeds the (?:snapshot|file) limit/i.test(e.message))
        setPathVisible(true);
      else queueMicrotask(() => $('#pick').focus());
    }
  } finally {
    busy = false;
    welcome.removeAttribute('aria-busy');
    for (const button of controls) button.disabled = false;
    if (name === 'close' && !projectId) $('#pick').focus();
  }
}
let recentRead = 0;
async function recentProjects() {
  const seq = ++recentRead;
  try {
    const { projects } = await api('recent-projects');
    if (seq !== recentRead || welcome.hidden) return;
    const box = $('#recent-projects'),
      ul = $('#recent-project-list');
    ul.replaceChildren();
    box.hidden = !projects.length;
    for (const row of projects) {
      const li = el('li'),
        open = button('', () => changeProject('reopen', { id: row.id }), 'recent-open');
      open.title = row.folder;
      const location = el('span', 'recent-location');
      location.append(el('strong', '', row.name), el('small', '', row.folder));
      open.append(glyph('folder'), location);
      const remove = button(
        'Remove',
        async () => {
          try {
            await action('forget-project', { id: row.id });
            await recentProjects();
            ($('#recent-project-list button') ?? $('#pick')).focus();
          } catch (e) {
            setFeedback(e.message);
          }
        },
        'text-act',
      );
      remove.setAttribute('aria-label', 'Remove ' + row.name + ' from recent projects');
      remove.replaceChildren(glyph('close'));
      remove.title = 'Remove from recent projects';
      li.append(open, remove);
      ul.append(li);
    }
  } catch (e) {
    if (seq === recentRead) setFeedback(e.message);
  }
}
function setPathVisible(open) {
  const toggle = $('#path-toggle');
  $('#path-form').hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.textContent = open ? 'Hide path' : 'Enter a path';
  if (open) $('#folder-path').focus();
}
$('#pick').onclick = () => changeProject('choose');
$('#path-toggle').onclick = () => setPathVisible($('#path-form').hidden);
$('#path-form').onsubmit = (e) => {
  e.preventDefault();
  const path = $('#folder-path').value.trim();
  if (path) void changeProject('open', { path });
};
for (const b of document.querySelectorAll('[data-example]'))
  b.onclick = () => changeProject('example', { name: b.dataset.example });
$('#change').onclick = () => {
  editing = !editing;
  apply(state);
  if (editing) $('#pick').focus();
  else $('#change').focus();
};
$('#studio-home').onclick = () => {
  if (projectId) {
    if (!editing) $('#change').click();
    else $('#pick').focus();
  } else {
    accountLanding = false;
    apply(state);
    $('#pick').focus();
  }
};
function selected() {
  return state.project?.targets.find((t) => t.id === activeTarget);
}
async function operation(name, extra = {}) {
  if (busy) return;
  busy = true;
  requestSeq++;
  try {
    apply(await action(name, { project: projectId, target: activeTarget, ...extra }));
    setFeedback('');
  } catch (e) {
    setFeedback(e.message);
  } finally {
    busy = false;
  }
}
$('#close-project').onclick = () =>
  changeProject('close', { project: projectId, target: activeTarget });
let accountLanding = false;
function resumeDesk() {
  view = 'coding';
  editing = false;
  accountLanding = !projectId;
  apply(state);
}
function addItem(selection, hint, fromDesk = false, stay = false) {
  const items = selectedItems(),
    item = { selection, ...hint },
    key = attachmentKey(item);
  if (!stay) {
    if (fromDesk) resumeDesk();
    else desk();
    returnFromSession();
  }
  if (items.some((i) => attachmentKey(i) === key)) {
    setFeedback('This item is already in the request.', true);
    return;
  }
  if (feedbackTimer) setFeedback('');
  void useItems([...items, item], true, !stay);
  syncPreviewRequest();
  if (stay) work.querySelector('.record-workflow')?.focus({ preventScroll: true });
}
function desk(selection, hint) {
  editing = false;
  accountLanding = !projectId;
  view = 'coding';
  apply(state);
  if (selection) void selectCode(selection, hint);
  if (selection) $('#task').focus({ preventScroll: true });
}
async function followupVersion(row) {
  if (row.base !== row.outcome && !(await replaceCapture('refreshCapture', {}))) return;
  desk();
  adjustRequest(row);
}
let deferredReview,
  deferredPick,
  refreshingCapture = false;
function openReview(id, compare = false) {
  view = 'changes';
  apply(state);
  const request = { id: typeof id === 'string' ? id : undefined, compare: compare === true };
  if (refreshingCapture) deferredReview = request;
  else review.open(request.id, request.compare);
}
if (desktop) $('[data-tab="changes"]').hidden = false;
initializeDesk?.(
  () => {
    view = 'files';
    apply(state);
  },
  openReview,
  () => desk(),
  viewSource,
  startDraftEvidence,
  () => (projectId ? desk() : changeProject('choose', {}, () => desk())),
  followupVersion,
  (items) => {
    const details = $('#chat-context-dialog');
    if (details.open) details.close();
    $('[data-tab="work"]').click();
    beginPicking({ fromDesk: true, originalItems: items });
  },
);
$('#accounts').onclick = () => {
  if (projectId) manageAssistants();
  else desk();
};
let refreshedVersion = '';
async function refreshChangedProject(p) {
  const key = p.id + '/' + p.changedVersion;
  if (
    !p.changedVersion ||
    key === refreshedVersion ||
    busy ||
    refreshingCapture ||
    editing ||
    (!['work', 'files'].includes(view) &&
      !(
        view === 'coding' &&
        !$('#chat-empty').hidden &&
        !currentSelection() &&
        !$('#task').value.trim()
      )) ||
    document.hidden ||
    window.tracecodeDirty ||
    hasCodingSession() ||
    pickTool.active ||
    library?.busy ||
    workflows.recording() ||
    document.querySelector('dialog[open]')
  )
    return;
  refreshedVersion = key;
  refreshingCapture = true;
  let refreshed;
  try {
    refreshed = await replaceCapture('refreshCapture', {}, true);
  } finally {
    refreshingCapture = false;
    const request = deferredReview;
    deferredReview = null;
    if (deferredPick) {
      deferredPick.project = refreshed?.project?.id ?? p.id;
      resumePicker();
    }
    if (request && projectId && view === 'changes') review.open(request.id, request.compare);
  }
}
async function replaceCapture(method, args, automatic = false) {
  if (busy || !projectId || (automatic ? window.tracecodeDirty : !discardDraft())) return;
  const keepConversation = hasCodingSession();
  const task = $('#task').value,
    selected = currentSelection(),
    group = selected?.kind === 'group' ? selectedItems() : null;
  busy = true;
  requestSeq++;
  setFeedback('Opening the updated working folder…');
  try {
    const value = await desktopCall(method, { ...args, project: projectId });
    const data = method === 'beginCheck' ? value.state : value;
    $('#retry-capture').hidden = true;
    const destination = view,
      retained = automatic ? captureDraft() : null,
      browser = automatic ? library?.saved() : null;
    if (automatic) workflows.transferReview(data.project.id, data.run, data.project.recordings);
    if (!automatic) view = 'work';
    editing = false;
    apply(data, automatic);
    if (automatic) {
      const unavailable = [];
      for (const item of retained.items.filter((i) => i.selection.kind === 'file')) {
        const file = item.selection.file,
          project = data.project.id;
        try {
          const meta = await api('files', { project, file });
          if (!meta.hash) {
            unavailable.push(file);
            continue;
          }
          if (meta.hash === item.selection.captureHash) continue;
          if (item.selection.visualId) {
            const src = await api('source', { project, file, line: 1, view: 'reader' });
            const update = await fileAttachment({
              project,
              file,
              src,
              register: (args) => desktopCall('reference', { project, ...args }),
              signal: AbortSignal.timeout(30000),
            });
            item.selection = update.selection;
            item.evidence = item.selection.visualId ? 'visualFile' : 'fileReference';
            if (update.issue) unavailable.push(file);
          } else {
            item.selection = { ...item.selection, captureHash: meta.hash };
            delete item.selection.line;
            delete item.selection.column;
          }
        } catch {
          unavailable.push(file);
        }
      }
      await resumeDraft(retained);
      if (projectId === data.project.id) {
        apply(data);
        if (view === 'files' && destination === 'files' && browser) library?.restore(browser);
      }
      setFeedback(
        unavailable.length
          ? 'Review the updated attachments in your draft: ' + unavailable.join(', ')
          : '',
      );
      return value;
    }
    $('#task').value = task;
    $('#task').dispatchEvent(new Event('input'));
    if (method === 'refreshCapture' && keepConversation) desk();
    else if (method === 'refreshCapture' && group) {
      const items = group.map(({ selection, label, location, evidence, batch, elementKey, run }) => ({
        ...(run && { run }),
        ...(elementKey && { elementKey }),
        selection:
          selection.kind === 'source' && location?.hash
            ? { ...selection, captureHash: location.hash }
            : selection,
        label,
        location,
        evidence,
        ...(batch && { batch }),
      }));
      desk();
      useItems(items, true);
    } else if (method === 'refreshCapture' && selected?.kind === 'source') {
      desk(selected);
      $('#task').value = task;
      $('#task').dispatchEvent(new Event('input'));
    }
    setFeedback(method === 'beginCheck' ? '' : 'Working folder recaptured.');
    return value;
  } catch (e) {
    setFeedback(e.message);
    if (automatic) $('#retry-capture').hidden = false;
  } finally {
    busy = false;
  }
}
$('#retry-capture').onclick = () => {
  refreshedVersion = '';
  if (state.project) void refreshChangedProject(state.project);
};
$('#account-projects').onclick = () => $('#studio-home').click();
const appDialog = $('#application-dialog');
let retiringPreview;
async function chooseApplication(chosen) {
  if (busy || !chosen) return;
  if (chosen === state.run?.target) {
    if (appDialog.open) appDialog.close();
    return;
  }
  const frame = work.querySelector('#application-frame');
  const options = $('#application-options');
  const target = state.project?.targets.find((t) => t.id === chosen);
  busy = true;
  requestSeq++;
  if (frame) {
    if (retiringPreview?.frame !== frame)
      retiringPreview = { frame, hidden: frame.hidden, project: projectId, run: state.run?.id };
    frame.hidden = true;
  }
  work.inert = true;
  work.setAttribute('aria-busy', 'true');
  options.inert = true;
  setFeedback(target ? 'Opening ' + target.title + '…' : 'Opening application…');
  try {
    apply(await action('launch', { project: projectId, target: chosen }));
    setFeedback('');
    if (state.run?.target === chosen) {
      if (appDialog.open) appDialog.close();
      if (runDialog.open) runDialog.close();
    }
  } catch (error) {
    // A lost launch response can arrive after the server retired the old application.
    try {
      apply(await api('state'));
    } catch {
      /* The next successful refresh reconciles the frame. */
    }
    setFeedback(error.message);
  } finally {
    select.value = activeTarget;
    options.inert = false;
    work.inert = false;
    work.removeAttribute('aria-busy');
    busy = false;
  }
}
select.onchange = () => chooseApplication(select.value);
$('#switch-application').onclick = () => {
  $('#application-options').replaceChildren(
    applicationPicker(state.project, state.run?.target, chooseApplication),
  );
  appDialog.showModal();
};
$('#close-applications').onclick = () => appDialog.close();
for (const b of document.querySelectorAll('[data-tab]'))
  b.onclick = () => {
    if (b.dataset.tab === 'changes') {
      openReview();
      return;
    }
    view = b.dataset.tab;
    apply(state);
  };
function setTab() {
  if (desktop)
    for (const item of document.querySelectorAll('.add-existing-item'))
      item.hidden = !currentSelection();
  if (view === 'files' && projectId && sourceProject !== projectId) {
    sourceProject = projectId;
    sourceFiles();
  } else if (view === 'files') library?.sync();
  for (const b of document.querySelectorAll('[data-tab]')) {
    if (b.dataset.tab === view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  document.body.dataset.view = view;
  $('#crumb-view').textContent = document.querySelector('[data-tab][aria-current]')?.textContent ?? '';
  for (const p of [work, files, $('#changes')]) p.hidden = p.id !== view;
  if (view !== 'work' || editing) pickTool.close();
  if (
    workflows.active() &&
    (projectId !== workflows.project() ||
      state.run?.id !== workflows.run() ||
      selected()?.id !== state.run?.target)
  )
    workflows.leave();
  review?.showNotice(view === 'work' && !editing);
  $('#coding').hidden = !desktop || view !== 'coding' || editing;
  if (!$('#coding').hidden)
    visitDesk?.([projectId, state.run?.id, state.run?.status, state.run?.interactions?.[0]].join('|'));
}
function heading(name, caption) {
  const n = el('div', 'sheet-head'),
    t = el('div');
  t.append(el('h2', '', name));
  if (caption) t.append(el('p', 'subtle', caption));
  n.append(t);
  return n;
}
function codeBlock(data) {
  const block = el('div', 'code-sheet');
  block.tabIndex = 0;
  block.setAttribute('role', 'region');
  block.setAttribute('aria-label', 'Source excerpt');
  data.lines.forEach((line, i) => {
    const row = el('div', data.first + i === data.line ? 'at' : '');
    row.append(el('b', '', data.first + i), markedLine(line, data.marks?.[i]));
    block.append(row);
  });
  return block;
}
const runDialog = $('#run-details');
let runDetailsTrigger;
function openRunDetails(e) {
  pickTool.close();
  runDetailsTrigger = e?.currentTarget;
  const t = selected();
  if (t) displayPlan(t, state.run?.target === t.id ? state.run : null);
  if (!runDialog.open) runDialog.showModal();
  $('#close-run-details').focus();
}
$('#run-state').onclick = openRunDetails;
$('#close-run-details').onclick = () => runDialog.close();
runDialog.addEventListener('close', () => {
  if (
    runDetailsTrigger?.isConnected &&
    !runDetailsTrigger.closest('[hidden]') &&
    (document.activeElement === document.body || runDialog.contains(document.activeElement))
  )
    runDetailsTrigger.focus({ preventScroll: true });
});
function displayPlan(t, run) {
  const sheet = el('section', 'runtime-plan');
  const grid = el('div', 'runtime-grid'),
    main = el('div', 'runtime-main'),
    side = el('aside', 'runtime-aside');
  side.setAttribute('aria-label', 'Runtime tools');
  const facts = el('dl', 'runtime-facts');
  const adapter =
    {
      oci: 'Isolated Linux container',
      'image-project': 'Project container',
      database: 'Private in-memory database',
      mysql: 'Isolated MySQL database',
      duckdb: 'Isolated DuckDB database',
      'sql-source': 'Read-only SQL declarations',
      stylesheet: 'Read-only stylesheet rules',
      static: 'Isolated browser preview',
      source: 'Source inspection',
    }[run?.browserSurface ? 'static' : (run?.adapter ?? t.adapter)] ?? t.adapter;
  for (const [label, value] of [
    [
      'Status',
      run ? (statusNames[run.status] ?? run.status) : t.blocked ? 'Unavailable' : 'Ready to start',
    ],
    ['Target', t.kind],
    ['Execution', adapter],
    ['Actual version', run?.resolved?.version],
    [
      'Verified HTTP server',
      run?.resolved?.observedWeb && run.resolved.observedWeb.kind + ' · port ' + run.resolved.port,
    ],
    [
      'Running engine',
      run?.database && [run.database.engine, run.database.version].filter(Boolean).join(' '),
    ],
  ]) {
    if (value) {
      const fact = el('div');
      fact.append(el('dt', '', label), el('dd', '', value));
      facts.append(fact);
    }
  }
  main.append(facts);
  if (t.entry) {
    const entry = el('div', 'run-entry');
    entry.append(
      el('span', '', 'Entry file'),
      t.entryFile
        ? button(t.entry, () => viewSource(t.entryFile), 'manifest-link')
        : el('code', '', t.entry),
    );
    main.append(entry);
  }
  if (t.composeFiles?.length > 1) {
    const disclosure = el('details', 'runtime-details'),
      list = el('ul', 'project-service-list');
    list.setAttribute('aria-label', 'Configuration files');
    for (const source of t.composeFiles) {
      const row = el('li');
      if (t.missingComposeFiles?.includes(source)) row.append(el('code', '', source + ' (missing)'));
      else row.append(button(source, () => viewSource(source), 'manifest-link'));
      list.append(row);
    }
    disclosure.append(el('summary', '', 'Configuration files'), list);
    main.append(disclosure);
  }
  const imageSurface = run?.resolved?.observedWeb ?? t.imageSurface;
  if (imageSurface?.source) {
    const surface = imageSurface,
      section = el('details', 'runtime-details'),
      list = el('ul', 'project-service-list');
    section.append(el('summary', '', 'Page source'));
    const add = (label, site) => {
      if (!site?.file) return;
      const row = el('li');
      row.append(
        el('span', '', label),
        button(
          site.file + (site.line ? ':' + site.line : ''),
          () => viewSource(site.file, site.line ?? 1),
          'manifest-link',
        ),
      );
      list.append(row);
    };
    add(run?.verifiedPage?.file === surface.source ? 'Matched the running page' : 'Declared document', {
      file: surface.source,
    });
    add(surface.kind + ' · ' + surface.port, surface.command);
    for (const site of surface.copies ?? [])
      add(surface.mounted ? 'Project mount' : 'Copy' + (site.stage ? ' in ' + site.stage : ''), site);
    section.append(list);
    main.append(section);
  }
  if (t.privateNetworks?.length) {
    const disclosure = el('details', 'runtime-details');
    disclosure.append(
      el('summary', '', 'Private networks'),
      table(
        ['Network', 'Connected services'],
        t.privateNetworks.map((n) => [n.name, n.members.join(', ')]),
      ),
    );
    for (const receiver of run?.resolved?.traceCollectors ?? []) {
      if (receiver.status !== 'running' || receiver.recoveries)
        disclosure.append(
          el(
            'p',
            'subtle',
            receiver.status === 'running'
              ? 'Trace collection resumed on ' + receiver.network + '.'
              : receiver.status === 'reconnecting'
                ? 'Reconnecting trace collection on ' + receiver.network + '…'
                : 'Trace collection is offline on ' + receiver.network + '.',
          ),
        );
    }
    main.append(disclosure);
  }
  const services = run?.services ?? (run?.service ? [run.service] : []);
  if (services.length) {
    const section = el('section', 'plan-evidence');
    section.append(el('h3', '', services.length === 1 ? 'Connected service' : 'Connected services'));
    const list = el('ul', 'project-service-list');
    for (const service of services) {
      const row = el('li'),
        identity = el('div');
      identity.append(el('strong', '', service.name), el('code', '', service.entry));
      row.append(identity, el('span', 'subtle', statusNames[service.status] ?? service.status));
      if (service.error) row.append(el('p', 'runtime-blocked', service.error));
      list.append(row);
    }
    section.append(list);
    main.append(section);
  }
  if (run?.browserSurface)
    main.append(
      el(
        'p',
        'subtle',
        'Showing ' + run.browserSurface.entry + ' in the browser. Server processes are offline.',
      ),
    );
  if (t.blocked || run?.error) main.append(el('p', 'runtime-blocked', t.blocked || run.error));
  if (run && (run.output || ['oci', 'image-project', 'mysql'].includes(t.adapter))) {
    const detail = el('details', 'runtime-details'),
      out = el('pre', 'run-log', run.output || 'No output yet.');
    out.dataset.runLog = '';
    detail.open = !!run.error;
    detail.append(el('summary', '', 'Run output'), out);
    main.append(detail);
  }
  const requirements = t.requirements.filter(
    (r) => !(t.adapter === 'static' && r.tool === 'Browser' && r.value === 'HTML / browser runtime'),
  );
  if (requirements.length) {
    const evidence = el('section', 'plan-evidence');
    evidence.append(el('h3', '', t.view === 'database' ? 'Engine selection' : 'Version evidence'));
    if (requirements.length === 1) {
      const req = requirements[0],
        record = el('dl', 'evidence-record');
      const fields = [
        [t.view === 'database' ? 'Project default' : 'Requirement', req.tool ?? 'Runtime'],
        ['Declaration', req.value],
        [
          'Source',
          req.sourceFile && req.sourceFile !== t.entryFile
            ? button(req.file, () => viewSource(req.sourceFile), 'manifest-link')
            : req.file,
        ],
      ];
      for (const [label, value] of fields) {
        const part = el('div'),
          dd = el('dd');
        dd.append(value ?? '');
        part.append(el('dt', '', label), dd);
        record.append(part);
      }
      evidence.append(record);
    } else
      evidence.append(
        table(
          ['Requirement', 'Declaration', 'Source'],
          requirements.map((r) => [
            r.tool ?? t.runtime?.tool ?? 'Runtime',
            r.value,
            r.sourceFile ? button(r.file, () => viewSource(r.sourceFile), 'manifest-link') : r.file,
          ]),
        ),
      );
    main.append(evidence);
  }
  if (t.runtime?.policy) main.append(el('p', 'subtle', 'Runtime selection · ' + t.runtime.policy));
  if (run?.security?.checks?.length) {
    const checks = el('section', 'security-checks');
    checks.append(el('h3', '', 'Security scans'));
    const ul = el('ul');
    for (const c of run.security.checks)
      ul.append(
        el(
          'li',
          '',
          (c.engine ? c.engine + ' · ' : '') +
            c.subject +
            ' · ' +
            { passed: 'Scan passed', blocked: 'Blocked', scanning: 'Scanning' }[c.status],
        ),
      );
    checks.append(ul);
    if (run.security.advisories?.length) {
      const more = el('details');
      more.append(el('summary', '', 'Other published security advisories'));
      const entries = el('ul');
      for (const a of run.security.advisories) {
        const li = el('li'),
          link = el('a', '', a.id);
        link.href = 'https://osv.dev/vulnerability/' + encodeURIComponent(a.id);
        link.rel = 'noopener';
        link.target = '_blank';
        li.append(a.name + ' ' + a.version + ' · ', link);
        entries.append(li);
      }
      more.append(entries);
      checks.append(more);
    }
    if (run.security.packages?.length) {
      const more = el('details');
      more.append(el('summary', '', run.security.packages.length + ' scanned wheel files'));
      const names = el('ul');
      for (const p of run.security.packages) {
        const li = el('li', '', p.filename);
        li.title = 'SHA-256 ' + p.sha256;
        names.append(li);
      }
      more.append(names);
      checks.append(more);
    }
    main.append(checks);
  }
  const steps = el('section', 'runtime-steps');
  for (const [title, commands] of [
    ['Install', t.install],
    ['Offline lifecycle', t.offlineInstall ? [t.offlineInstall] : []],
    ['Build prerequisites', t.prerequisites?.map((p) => p.argv)],
    ['Build', t.build],
    ['Run', t.run?.length ? [t.run] : []],
  ]) {
    if (commands?.length) {
      const row = el('div', 'command-step');
      row.append(el('h4', '', title));
      for (const [i, command] of commands.entries()) {
        if (title === 'Build prerequisites') {
          const p = t.prerequisites[i];
          row.append(
            el(
              'p',
              'subtle',
              p.reason +
                ' · ' +
                (p.dir || 'Project root') +
                (p.evidence ? ' · Used in ' + p.evidence : ''),
            ),
          );
        }
        row.append(el('pre', '', command.join(' ')));
      }
      steps.append(row);
    }
  }
  if (steps.childNodes.length) main.append(el('h3', '', 'Launch commands'), steps);
  for (const note of t.notes) main.append(el('p', 'subtle', note));
  const technical = el('details', 'runtime-details'),
    details = el('dl');
  for (const [key, value] of [
    ['Runtime image', run?.resolved?.image ?? t.image],
    ['Resolved image ID', run?.resolved?.imageId],
    ['HTTP port', run?.resolved?.port],
    [
      'Startup response',
      run?.resolved?.entryStatus && run.resolved.entryMethod + ' / · HTTP ' + run.resolved.entryStatus,
    ],
    ['Network', run?.resolved?.network],
    ['Declared packages', t.dependencies?.join(', ')],
    ['Install folder', t.packageGraph && (t.packageGraph.installDir || 'Project root')],
    [
      'Dependency evidence',
      t.packageGraph &&
        t.packageGraph.lockedPackages +
          ' locked packages · ' +
          t.packageGraph.localPackages +
          ' local packages · ' +
          t.packageGraph.coverage,
    ],
  ]) {
    if (value) details.append(el('dt', '', key), el('dd', '', value));
  }
  if (details.childNodes.length) {
    technical.append(el('summary', '', 'Runtime details'), details);
    main.append(technical);
  }
  if (t.scripts) {
    const engine = el('section', 'engine-control'),
      label = el('label', '', 'SQL engine'),
      dialect = el('select');
    label.htmlFor = 'plan-sql-engine';
    dialect.id = label.htmlFor;
    const names = { sqlite: 'SQLite', postgres: 'PostgreSQL', mysql: 'MySQL', duckdb: 'DuckDB' };
    if (t.adapter === 'sql-source') names[t.dialect] = t.kind + ' · declarations';
    for (const [k, v] of Object.entries(names)) dialect.append(new Option(v, k));
    const current = run?.dialect ?? t.dialect;
    dialect.value = current;
    const running = run?.status === 'running';
    const open = button(
      '',
      () => {
        runDialog.close();
        if (running && dialect.value === current) {
          view = 'work';
          apply(state);
        } else {
          view = 'work';
          void operation('launch', { dialect: dialect.value });
        }
      },
      'quiet',
    );
    const update = () => {
      open.textContent =
        running && dialect.value === current ? 'View database' : 'Open with ' + names[dialect.value];
    };
    dialect.onchange = update;
    update();
    engine.append(label, dialect, open);
    side.append(engine);
  }
  const archive = el('section', 'archive-control'),
    link = el('a', 'archive-link', 'Open trace archive ↗');
  link.href = state.project.workbench + '/';
  link.target = '_blank';
  link.rel = 'noopener';
  const connection = el('details', 'runtime-details');
  connection.append(el('summary', '', 'MCP connection'), el('code', '', state.project.workbench));
  archive.append(el('h3', '', 'Trace archive'), link, connection);
  side.append(archive);
  grid.append(main, side);
  sheet.append(grid);
  plan.replaceChildren(sheet);
}
let library,
  showSourceFile,
  sourceProject = '';
function viewSource(file, line = 1, column) {
  if (runDialog.open) runDialog.close();
  view = 'files';
  apply(state);
  void showSourceFile?.(file, line, true, column != null, column);
}
function sourceFiles() {
  library?.dispose();
  library = sourceExplorer({
    host: files,
    project: state.project,
    entry: selected()?.entry ?? '',
    request: api,
    desktop,
    existing: () => selectedItems?.() ?? [],
    choose: desk,
    reference: (args) => desktopCall('reference', { ...args, project: projectId }),
    commit: async (items, notice) => {
      desk();
      await useItems(items, true);
      if (notice) setFeedback(notice);
    },
  });
  showSourceFile = library.open;
}
let releaseEvidenceSpace;
function clearEvidenceSpace() {
  releaseEvidenceSpace?.();
  releaseEvidenceSpace = undefined;
}
function evidenceFrame() {
  const s = el('section', 'evidence-sheet waiting');
  s.id = 'click-evidence';
  s.tabIndex = -1;
  s.setAttribute('aria-label', 'Interaction evidence');
  const copy = el('div');
  copy.append(
    el('h2', '', 'Interaction evidence'),
    el('p', '', 'Use a control in the preview to see which code ran.'),
  );
  s.append(glyph('trace'), copy);
  return s;
}
async function showTrace(id) {
  const dest = $('#click-evidence');
  if (!dest || !id || evidenceHidden) return;
  const current = projectId,
    seq = ++renderSeq;
  const place =
    evidenceReturn?.project === current && evidenceReturn.trace === id ? evidenceReturn : null;
  const workflowBack = place
    ? () => {
        setEvidence(false);
        if (place.recording) recordingHistory.open($('#open-workflows'), place.fromDesk, place);
        else {
          const list = $('#workflow-list');
          list.open = true;
          list.querySelector('[data-inspect-trace="' + CSS.escape(id) + '"]')?.focus();
        }
      }
    : null;
  try {
    const data = await api('trace', { project: current, trace: id });
    if (seq !== renderSeq || projectId !== current || dest !== $('#click-evidence')) return;
    const root =
      data.spans.find((s) => s.layer === 'ui' && !s.parentId) ??
      data.spans.find((s) => s.layer === 'ui');
    const title = root?.feature
      ? featureTitle(root.feature)
      : root?.controlLabel || root?.name || 'Recorded interaction';
    traceNames.set(id, title);
    if (traceNames.size > 80) traceNames.delete(traceNames.keys().next().value);
    const history = state.run?.interactions ?? [];
    const signature = JSON.stringify([
      id,
      data.spans.map((s) => [
        s.spanId,
        s.start,
        s.end,
        s.status,
        s.httpStatus,
        s.name,
        s.layer,
        s.service,
        s.clockId,
        s.source?.file,
        s.source?.line,
      ]),
      sourceChoice,
      title,
      history,
      evidenceReturn?.recording ?? evidenceReturn?.trace === id,
    ]);
    if (traceStamp === signature) return;
    const groups = evidenceGroups(data.spans).map(({ name, spans }) => {
      const located = spans.filter((span) => span.source?.file && span.source.line);
      const defaultSpan =
        name === 'Interface' || name === 'Backend'
          ? (located.find((span) => span.name.startsWith('Entered ')) ?? located[0])
          : undefined;
      const manual = Object.hasOwn(sourceChoice ?? {}, name);
      const selected = manual ? sourceChoice[name] : defaultSpan?.spanId;
      return { name, spans, selected, full: !!selected && sourceChoice?.expanded?.[name] === selected };
    });
    const details = new Map();
    await Promise.all(
      groups
        .filter((g) => g.selected)
        .map(async (g) => {
          try {
            const detail = await api('evidence', {
              project: current,
              trace: id,
              span: g.selected,
              ...(data.spans.length === 1 && { context: 'surrounding' }),
            });
            details.set(g.selected, detail.excerpt);
          } catch {
            /* Keep the rest of the trace visible when a source excerpt expires. */
          }
        }),
    );
    if (seq !== renderSeq || dest !== $('#click-evidence') || evidenceHidden) return;
    const same = dest.dataset.trace === id;
    const expanded = new Set(
      same
        ? [...dest.querySelectorAll('.trace-stage[data-expanded=true]')].map((n) => n.dataset.system)
        : [],
    );
    const scroll = same ? dest.scrollTop : 0;
    const items = interactionInspector({
      id,
      title,
      spans: data.spans,
      groups,
      details,
      expanded,
      history,
      names: traceNames,
      workbench: state.project.workbench,
      codeBlock,
      onClose: () => setEvidence(false),
      onReturn: workflowBack,
      onTrace: (trace) => {
        evidenceReturn = null;
        manualTrace = true;
        latestTrace = trace;
        sourceChoice = null;
        traceStamp = '';
        void showTrace(trace);
      },
      onSource: (name, span) => {
        sourceChoice = {
          ...sourceChoice,
          [name]: span,
          expanded: { ...sourceChoice?.expanded, [name]: null },
        };
        void showTrace(id);
      },
      onLines: (name, span, expand) => {
        sourceChoice = {
          ...sourceChoice,
          [name]: span,
          expanded: { ...sourceChoice?.expanded, [name]: expand ? span : null },
        };
        void showTrace(id);
      },
      onOpenFile: viewSource,
      onRetry: () => {
        traceStamp = '';
        void showTrace(id);
      },
      onAttach: desktop
        ? (s) =>
            s
              ? addItem(
                  { kind: 'interaction', traceId: id, spanId: s.spanId },
                  {
                    label: s.name,
                    evidence: 'recorded',
                    location: { file: s.source.file, line: s.source.line },
                  },
                )
              : addItem({ kind: 'interaction', traceId: id }, { label: title, evidence: 'recorded' })
        : null,
      onInspect: async (span, name) => {
        if (!dest.isConnected || dest.dataset.trace !== id || evidenceHidden) return;
        if (span.source?.file && span.source.line) {
          sourceChoice = { ...sourceChoice, [name]: span.spanId };
          await showTrace(id);
        }
        if (!dest.isConnected || dest.dataset.trace !== id || evidenceHidden) return;
        const selector = '[data-operation-detail="' + CSS.escape(span.spanId) + '"]';
        if (!dest.querySelector(selector)) dest.querySelector('#more-' + name)?.click();
        const op = dest.querySelector(selector),
          target = op?.querySelector('button[data-span]') ?? op;
        target?.focus({ preventScroll: true });
        revealEvidence(op);
      },
    });
    const focused = dest.contains(document.activeElement) ? document.activeElement : null;
    const focus = focused?.dataset;
    dest.dataset.trace = id;
    delete dest.dataset.error;
    dest.classList.remove('waiting');
    clearEvidenceSpace();
    const only = data.spans.length === 1 ? data.spans[0] : null;
    // A very short recording can share a compact strip with its source while the preview uses the full width.
    // Keep the placement stable when the user simply opens or closes an excerpt on the same recording.
    const layoutKey = JSON.stringify([
      id,
      data.spans.length,
      history.length,
      only?.source?.file,
      only?.source?.line,
    ]);
    const excerpt = only && details.get(only.spanId);
    if (dest.dataset.layoutKey !== layoutKey || excerpt) {
      const brief = String(
        Boolean(
          only &&
          history.length <= 4 &&
          (!only.source?.line || (excerpt?.lines && excerpt.lines.length <= 4)),
        ),
      );
      if (dest.dataset.layoutKey !== layoutKey || dest.dataset.brief !== brief)
        delete dest.dataset.compactSize;
      dest.dataset.layoutKey = layoutKey;
      dest.dataset.brief = brief;
    }
    dest.replaceChildren(...items);
    releaseEvidenceSpace = fitEvidence(dest);
    dest.scrollTop = scroll;
    const jump = $('#evidence-jump');
    if (jump) {
      jump.hidden = false;
      jump.setAttribute('aria-expanded', 'true');
    }
    if (focused?.id && focused !== dest) {
      const target =
        dest.querySelector('#' + CSS.escape(focused.id)) ??
        (focus?.sourceFor && dest.querySelector('[data-span="' + CSS.escape(focus.sourceFor) + '"]'));
      const visible = target && !target.disabled && target.getClientRects().length;
      const alternate = focused?.classList.contains('history-step')
        ? dest.querySelector('#captured-interaction')
        : focus?.sourceFor
          ? dest.querySelector('[data-span="' + CSS.escape(focus.sourceFor) + '"]')
          : null;
      (visible ? target : (alternate ?? dest)).focus({ preventScroll: true });
    } else if (focus?.span)
      dest
        .querySelector('[data-span="' + CSS.escape(focus.span) + '"]')
        ?.focus({ preventScroll: true });
    else if (focus?.operation)
      dest
        .querySelector('[data-operation="' + CSS.escape(focus.operation) + '"]')
        ?.focus({ preventScroll: true });
    traceStamp = signature;
  } catch (e) {
    if (seq !== renderSeq || !dest.isConnected || evidenceHidden) return;
    traceStamp = '';
    const key = JSON.stringify([id, e.message, !!workflowBack]);
    if (dest.dataset.error === key) return;
    dest.dataset.error = key;
    dest.dataset.trace = id;
    dest.classList.remove('waiting');
    const issue = el('div', 'trace-unavailable'),
      actions = el('div', 'trace-actions');
    actions.append(button('Try again', () => void showTrace(id), 'quiet'));
    if (workflowBack) actions.append(button('Back to workflow', workflowBack, 'text-act'));
    actions.append(button('Close evidence', () => setEvidence(false), 'text-act'));
    issue.append(el('h2', '', 'Interaction evidence'), el('p', 'subtle', e.message), actions);
    clearEvidenceSpace();
    dest.replaceChildren(issue);
  }
}
function setEvidence(open, focus = true) {
  if (!open) clearEvidenceSpace();
  evidenceHidden = !open;
  if (!open) evidenceReturn = null;
  renderSeq++;
  traceStamp = '';
  const panel = $('#click-evidence'),
    trigger = $('#evidence-jump');
  if (!panel || !trigger) return;
  panel.hidden = !open;
  trigger.hidden = open && !latestTrace;
  trigger.setAttribute('aria-expanded', String(open));
  if (open) {
    if (latestTrace) void showTrace(latestTrace);
    if (focus) {
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: 'nearest' });
    }
  } else if (focus) trigger.focus({ preventScroll: true });
}
document.addEventListener('keydown', (e) => {
  if (
    e.key === 'Escape' &&
    !e.defaultPrevented &&
    !document.querySelector('dialog[open],.pick-tray') &&
    view === 'work' &&
    !evidenceHidden &&
    $('#click-evidence')?.contains(document.activeElement)
  ) {
    e.preventDefault();
    setEvidence(false);
  }
});
const receivePreviewEvent = createPreviewEvents({
  current: () => ({
    project: projectId,
    run: state.run?.id,
    origin: previewPeerOrigin(),
    frame: $('#application-frame'),
  }),
  submit: action,
  notice: setFeedback,
  gap: () => workflows.gap(),
});
window.addEventListener('message', (e) => {
  if (previewPages?.receive(e) || fletInspector.receive(e) || receivePreviewEvent(e)) return;
  workflows.receive(e);
  const frame = $('#application-frame');
  if (pickTool.receive(e)) return;
  if (
    frame?.contentWindow === e.source &&
    previewPeerOrigin() === e.origin &&
    e.data?.type === 'tracecode.interaction' &&
    /^[0-9a-f]{32}$/.test(e.data.traceId)
  ) {
    manualTrace = false;
    evidenceReturn = null;
    latestTrace = e.data.traceId;
    sourceChoice = null;
    traceStamp = '';
    void showTrace(latestTrace);
  }
});
function logPane() {
  const n = el('section', 'console-sheet');
  n.append(heading('Application output'));
  const pre = el('pre', 'output');
  pre.id = 'run-output';
  pre.setAttribute('aria-label', 'Application output');
  const locations = el('section', 'reported-locations');
  locations.id = 'output-locations';
  locations.hidden = true;
  n.append(pre, locations);
  return n;
}
const shownPreviewDraft = new WeakMap();
function syncPreviewRequest() {
  const shelf = work.querySelector('.preview-request');
  if (!desktop || !shelf) return;
  const draft = currentSelection();
  if (shownPreviewDraft.get(shelf) === draft) return;
  shownPreviewDraft.set(shelf, draft);
  const items = selectedItems();
  shelf.hidden = !items.length;
  if (!items.length) return;
  const groups = attachmentGroups(items),
    count = { group: 0, workflow: 0, item: 0 };
  for (const group of groups) count[group.kind]++;
  shelf.querySelector('output').textContent = Object.entries(count)
    .filter(([, n]) => n)
    .map(([kind, n]) => n + ' ' + (kind === 'group' ? 'preview group' : kind) + (n === 1 ? '' : 's'))
    .join(' · ');
}
function runnerRecovery(run) {
  const panel = el('section', 'runner-recovery');
  const body = el('div');
  if (run.browserSurface) {
    body.append(
      el(
        'strong',
        '',
        run.browserSurface.kind === 'source' ? 'Browser preview' : 'Showing the saved browser build',
      ),
      el('p', '', 'The interface is running in your browser. Server processes are offline.'),
    );
  } else {
    body.append(el('strong', '', 'Start the project sandbox'), el('p', '', run.engineIssue.message));
  }
  const actions = el('div', 'runner-actions');
  const retry = button('Retry sandbox', () => operation('launch'), 'quiet');
  retry.disabled = state.setup?.phase === 'installing';
  actions.append(retry);
  if (state.setup?.phase === 'failed') body.append(el('p', '', state.setup.error));
  if (state.localSetup && ['missing', 'startup'].includes(run.engineIssue.reason)) {
    const install = button('Set up local runner', () => operation('setup'), 'text-act');
    install.disabled = state.setup?.phase === 'installing';
    if (install.disabled) install.textContent = 'Setting up the runner…';
    install.title = 'Install or repair the dedicated TraceCode WSL runner on this computer';
    actions.append(install);
  }
  panel.append(body, actions);
  return panel;
}
function renderWork(t, run) {
  const status = run?.status ?? 'idle',
    terminal = ['failed', 'completed', 'stopped'].includes(status);
  const key = [
    projectId,
    t.id,
    run?.id,
    run?.preview,
    status === 'running' || terminal ? status : 'pending',
    run?.executables?.join(),
    Boolean(run?.error),
    state.setup?.phase,
  ].join('|');
  if (key !== surface) {
    previewPages?.dispose();
    previewPages = null;
    pickTool.close();
    surface = key;
    fletInspector.close();
    evidenceHidden = false;
    latestTrace = '';
    manualTrace = false;
    traceStamp = '';
    renderSeq++;
    clearEvidenceSpace();
    work.replaceChildren();
    if (!run) {
      work.append(
        heading(t.kind, t.entry),
        el(
          'p',
          'sheet-empty',
          t.blocked ??
            (t.adapter === 'source'
              ? 'Open Source files to inspect this project.'
              : state.project.launchNotice || 'Preparing the project…'),
        ),
      );
      if (t.launchDiagnostic?.file) {
        const { file, line } = t.launchDiagnostic;
        work.append(
          button(
            'Open ' + file + (line ? ' · line ' + line : ''),
            () => viewSource(file, line ?? 1),
            'quiet',
          ),
        );
      } else if (t.adapter === 'source')
        work.append(button('Browse source files', () => $('[data-tab="files"]').click(), 'quiet'));
    } else if (run.error) {
      work.append(
        run.engineIssue ? runnerRecovery(run) : heading('Launch failed', run.error),
        button('Inspect run details', openRunDetails, 'quiet'),
        logPane(),
      );
    } else if (run.status === 'choose-executable') {
      work.append(heading('Choose an executable'));
      for (const name of run.executables)
        work.append(button(name, () => operation('launch', { executable: name })));
    } else if (t.view === 'styles' && status === 'running') {
      const identity = surface;
      work.append(el('p', 'subtle', 'Reading stylesheet rules…'));
      api('styles', { project: projectId })
        .then((data) => {
          if (surface === identity)
            work.replaceChildren(styleExplorer(data, viewSource, desktop ? desk : null));
        })
        .catch((e) => {
          if (surface === identity) work.textContent = e.message;
        });
    } else if (run.api?.routes.length) {
      const head = heading('API endpoints', 'Registered by the running FastAPI application.'),
        toolbar = el('div', 'endpoint-tools'),
        search = el('input'),
        list = el('ul', 'endpoint-list'),
        count = el('p', 'subtle');
      const label = el('label', '', 'Find an endpoint');
      search.type = 'search';
      search.id = 'endpoint-filter';
      label.htmlFor = search.id;
      count.setAttribute('role', 'status');
      toolbar.append(label, search, count);
      work.append(head, toolbar, list);
      const render = () => {
        const term = search.value.toLowerCase().trim();
        list.replaceChildren();
        const rows = run.api.routes.filter((r) =>
          [...r.methods, r.path, r.name].join(' ').toLowerCase().includes(term),
        );
        count.textContent =
          rows.length +
          (rows.length === 1 ? ' endpoint' : ' endpoints') +
          (run.api.limited ? ' · first 400 available' : '');
        for (const r of rows) {
          const li = el('li'),
            method = el('span', 'endpoint-method', r.methods.join(' / ')),
            name = el('div', 'endpoint-name');
          name.append(el('code', '', r.path), el('small', '', r.name));
          li.append(method, name);
          if (r.source) {
            const actions = el('div', 'endpoint-actions'),
              { file, line, hash } = r.source;
            actions.append(
              button(file + ':' + line, () => viewSource(file, line), 'text-act endpoint-source'),
            );
            if (desktop)
              actions.append(
                button(
                  'Work on endpoint',
                  () =>
                    desk(
                      {
                        kind: 'endpoint',
                        method: r.methods.join(' / '),
                        path: r.path,
                        file,
                        line,
                        captureHash: hash,
                      },
                      {
                        label: r.methods.join(' / ') + ' ' + r.path,
                        location: { file, line },
                        evidence: 'source',
                      },
                    ),
                  'quiet',
                ),
              );
            li.append(actions);
          }
          list.append(li);
        }
      };
      search.oninput = render;
      render();
    } else if (run.preview) {
      const grid = el('div', 'app-grid'),
        preview = el('section', 'app-frame'),
        top = heading(t.view.includes('game') ? 'Game preview' : 'Application preview');
      const toolbar = el('div', 'preview-tools');
      top.append(toolbar);
      const frame = el('iframe');
      frame.id = 'application-frame';
      frame.title = 'Running project';
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-pointer-lock');
      frame.setAttribute('allow', 'cross-origin-isolated; fullscreen; gamepad');
      frame.src = run.previewEntry ?? run.preview;
      if (desktop) {
        const pick = button('Choose items', () => beginPicking(), 'primary pick-item');
        pick.setAttribute('aria-pressed', 'false');
        const record = button('Record workflow', () => void workflows.start(), 'quiet record-workflow');
        const history = button(
          'Recorded workflows',
          (e) => recordingHistory.open(e.currentTarget),
          'text-act',
        );
        history.id = 'open-workflows';
        history.hidden = !state.project.recordings?.length;
        toolbar.append(pick, record, history);
      }
      const jump = button('View evidence', () => setEvidence(true), 'quiet jump-evidence');
      jump.id = 'evidence-jump';
      jump.setAttribute('aria-controls', 'click-evidence');
      jump.setAttribute('aria-expanded', 'false');
      jump.hidden = true;
      const foot = el('div', 'preview-foot');
      foot.append(jump);
      preview.append(top);
      if (run.browserSurface) preview.append(runnerRecovery(run));
      else if (run.service || run.services) {
        const note = el('section', 'runner-recovery');
        note.dataset.serviceHealth = '';
        note.setAttribute('role', 'status');
        note.hidden = true;
        preview.append(note);
      }
      if (desktop) {
        const shelf = el('div', 'preview-request'),
          count = el('output');
        shelf.hidden = true;
        shelf.setAttribute('role', 'group');
        shelf.setAttribute('aria-label', 'Current request');
        shelf.append(
          glyph('layers'),
          el('strong', '', 'In your request'),
          count,
          button('Review request', () => desk(), 'text-act'),
        );
        preview.append(shelf);
      }
      preview.append(frame, foot);
      grid.append(preview, evidenceFrame());
      work.append(grid);
      previewPages = mountPreviewPages({
        frame,
        toolbar,
        project: projectId,
        run,
        api,
        onSource: (file, line) => viewSource(file, line),
        canSwitch: () => !pickTool.active && !workflows.recording(),
        feedback: setFeedback,
        workflowGap: () => workflows.gap(),
        disconnected: () => workflows.disconnected(),
      });
    } else if (t.view === 'database' && status === 'running') {
      const stamp = surface,
        proj = projectId;
      work.append(heading('Reading schema'));
      api('schema', { project: proj })
        .then((data) => {
          if (surface === stamp)
            work.replaceChildren(
              schemaView(
                data,
                (table, offset) => api('rows', { project: proj, table, offset }),
                (table, direction) => api('layout', { project: proj, table, direction }),
                desktop ? (table) => desk({ kind: 'relation', table }) : undefined,
                desktop
                  ? {
                      has: () => !!currentSelection(),
                      add: (table, label) =>
                        addItem({ kind: 'relation', table }, { label, evidence: 'catalog' }),
                    }
                  : null,
              ),
            );
        })
        .catch((e) => {
          if (surface === stamp) work.textContent = e.message;
        });
    } else if (t.view === 'native-game' && status === 'running') {
      const block = el('section', 'app-frame'),
        screen = el('img', 'live-frame');
      screen.id = 'native-screen';
      screen.tabIndex = 0;
      screen.alt = 'Interactive native game viewport';
      screen.src = '/studio-api/display?' + new URLSearchParams({ project: projectId, run: run.id });
      block.append(
        heading(
          'Native display',
          'Click the display to send input. Arrow keys, WASD, Enter and Space are available.',
        ),
        screen,
      );
      work.append(block);
      if (t.scene?.file) {
        const grid = el('div', 'app-grid'),
          scene = el('section', 'evidence-sheet');
        scene.append(heading('Scene definition', t.scene.file));
        const readout = el('div');
        const showSource = async (file, line) => {
          try {
            readout.replaceChildren(
              heading(file),
              codeBlock(await api('source', { project: projectId, file, line })),
              ...(desktop
                ? [button('Work on this source', () => desk({ kind: 'source', file, line }), 'quiet')]
                : []),
            );
          } catch (e) {
            readout.textContent = e.message;
          }
        };
        for (const node of t.scene.nodes) {
          const row = el('div', 'rel-row');
          row.append(
            button(
              node.path === '.' ? node.name : node.path,
              () => showSource(t.scene.file, node.line),
              'text-act',
            ),
            el('small', '', node.type),
          );
          if (node.script)
            row.append(button(node.script, () => showSource(node.script, 1), 'text-act'));
          scene.append(row);
        }
        if (t.scene.connections.length) {
          scene.append(el('h3', '', 'Declared signal connections'));
          for (const c of t.scene.connections)
            scene.append(
              button(
                c.from + ' · ' + c.signal + ' → ' + c.method,
                () => showSource(t.scene.file, c.line),
                'text-act',
              ),
            );
        }
        scene.append(readout);
        grid.append(block, scene);
        work.replaceChildren(grid);
      }
      screen.onclick = (e) => {
        const r = screen.getBoundingClientRect();
        screen.focus();
        void action('input', {
          project: projectId,
          type: 'pointer',
          x: Math.min(959, Math.floor(((e.clientX - r.left) * 960) / r.width)),
          y: Math.min(539, Math.floor(((e.clientY - r.top) * 540) / r.height)),
        }).catch((e) => setFeedback(e.message));
      };
      for (const type of ['keydown', 'keyup'])
        screen.addEventListener(type, (e) => {
          if (
            [
              'ArrowUp',
              'ArrowDown',
              'ArrowLeft',
              'ArrowRight',
              ' ',
              'Enter',
              'Escape',
              'w',
              'a',
              's',
              'd',
            ].includes(e.key)
          ) {
            e.preventDefault();
            void action('input', { project: projectId, type, key: e.key }).catch((e) =>
              setFeedback(e.message),
            );
          }
        });
    } else {
      work.append(logPane());
      if (t.view === 'console' && status === 'running') {
        const f = el('form', 'open-actions'),
          label = el('label', 'studio-field', 'Standard input'),
          i = el('input');
        label.append(i);
        f.append(label, el('button', 'quiet', 'Send line'));
        f.onsubmit = (e) => {
          e.preventDefault();
          void action('input', { project: projectId, text: i.value })
            .then(() => (i.value = ''))
            .catch((e) => setFeedback(e.message));
        };
        work.append(f);
      }
    }
  }
  const health = work.querySelector('[data-service-health]');
  if (health) {
    const services = run?.services ?? (run?.service ? [run.service] : []);
    const missing = services.filter((s) => s.status !== 'running');
    const signature = JSON.stringify([run?.startingServices, run?.retryingServices, missing]);
    if (signature !== health.dataset.status) {
      health.dataset.status = signature;
      health.hidden = !missing.length;
      health.replaceChildren();
      if (missing.length && run.startingServices) {
        health.append(
          el(
            'strong',
            '',
            missing.length === 1
              ? 'Connecting ' + missing[0].name + '…'
              : 'Connecting ' + missing.length + ' project services…',
          ),
        );
      } else if (missing.length) {
        const summary = el('div');
        summary.append(
          el(
            'strong',
            '',
            missing.length === 1
              ? missing[0].name + ' is offline'
              : missing.length + ' project services are offline',
          ),
          el(
            'p',
            '',
            missing.length === 1
              ? missing[0].error || 'This part of the application is unavailable.'
              : missing.map((s) => s.name).join(', '),
          ),
        );
        const retry = button(
          run.retryingServices ? 'Retrying…' : 'Retry unavailable services',
          () => operation('retry-services', { run: run.id }),
          'quiet',
        );
        retry.disabled = !!run.retryingServices;
        health.append(summary, retry);
      }
    }
  }
  const archived = $('#open-workflows');
  if (archived) archived.hidden = !state.project.recordings?.length || workflows.active();
  const located = $('#output-locations');
  if (located) reportedLocations(located, run?.sourceLocations, viewSource, desktop ? desk : null);
  const pre = $('#run-output');
  if (pre && pre.textContent !== (run?.output || statusNames[status]))
    pre.textContent = run?.output || statusNames[status] || '';
  if (run?.error && state.setup?.phase === 'installing' && pre)
    pre.textContent = state.setup.output || 'Installing the local Linux runner…';
  if (run?.error && state.setup?.phase === 'failed' && pre) pre.textContent = state.setup.error;
  if (run?.interactions.length && !manualTrace) {
    const id = run.interactions[0];
    if (id !== latestTrace) {
      latestTrace = id;
      sourceChoice = null;
    }
  }
  if (latestTrace && view === 'work' && !evidenceHidden) void showTrace(latestTrace);
  previewPages?.hint(run?.usesSiteSession);
  workflows.sync(run?.workflow);
  syncPreviewRequest();
}
const syncSecurity = securityReview(desktopCall, (r) => {
  desk();
  const field = $('#task'),
    instruction =
      'Review the current ' +
      r.file +
      (r.line ? ' around line ' + r.line : ' in the Git index using path metadata only') +
      ' for this finding: ' +
      r.title +
      '. ' +
      (r.sourceLine && r.sourceLine !== r.line
        ? 'Inspect the value from line ' + r.sourceLine + '. '
        : '') +
      r.fix +
      ' Preserve unrelated work and verify the fix.';
  if (!field.value.includes(instruction)) {
    field.value = field.value.trimEnd() + (field.value.trim() ? '\n\n' : '') + instruction;
    field.dispatchEvent(new Event('input'));
  }
  field.focus();
});
let oldPlan = '';
function apply(data, continuingCapture = false) {
  if (retiringPreview && data !== state) {
    const { frame, hidden, project, run } = retiringPreview;
    if (frame.isConnected && data.project?.id === project && data.run?.id === run && data.run?.preview)
      frame.hidden = hidden;
    retiringPreview = null;
  }
  state = data;
  const p = data.project;
  syncSecurity(p && !editing ? p.id : '', p && !editing ? p.sourceSecurity : null, continuingCapture);
  review?.set(p, data.run);
  if (!p || editing || view !== 'changes') review?.hide();
  projectChanged?.(p?.id ?? '', p?.workbench);
  if (p) accountLanding = false;
  if (!p) {
    previewPages?.dispose();
    previewPages = null;
    editing = false;
    projectId = '';
    surface = '';
    latestTrace = '';
    renderSeq++;
    sourceChoice = null;
    clearEvidenceSpace();
    work.replaceChildren();
    plan.replaceChildren();
    library?.dispose();
    library = null;
    showSourceFile = null;
    files.replaceChildren();
  }
  if (runDialog.open && (!p || editing || (p.id !== projectId && !continuingCapture)))
    runDialog.close();
  if (!p || editing || view !== 'files')
    for (const video of files.querySelectorAll('video')) if (!video.paused) video.pause();
  document.body.dataset.view = p && !editing ? view : '';
  if (!p || editing || view !== 'work') {
    pickTool.close();
    fletInspector.close();
    if (workflows.active() && (!p || p.id !== workflows.project() || state.run?.id !== workflows.run()))
      workflows.leave();
  }
  welcome.hidden = (!!p && !editing) || accountLanding;
  $('#coding').hidden = !desktop || (p ? editing || view !== 'coding' : !accountLanding);
  $('#account-projects').hidden = !!p || !accountLanding;
  $('#desk-title').textContent = !p && accountLanding ? 'Assistants' : 'Conversation';
  project.hidden = !p || editing;
  $('#change').hidden = !p;
  $('#close-project').hidden = !p || !editing;
  const changeLabel = editing ? 'Return to project' : 'Change folder';
  $('#change .utility-label').textContent = changeLabel;
  $('#change').setAttribute('aria-label', changeLabel);
  $('#change').title = changeLabel;
  const inProject = Boolean(p && !editing);
  document.body.classList.toggle('in-project', inProject);
  document.body.classList.toggle('account-landing', !p && accountLanding);
  for (const node of [$('#project-identity'), $('#project-nav'), $('#find-trigger')])
    node.hidden = !inProject;
  const currentLocation = [
    p?.id,
    editing,
    accountLanding,
    p?.id !== projectId && !continuingCapture ? 'work' : view,
  ].join('|');
  if (currentLocation !== surfaceLocation) {
    surfaceLocation = currentLocation;
    if (!welcome.hidden) void recentProjects();
    if ($('#recorded-workflows').open) recordingHistory.close();
    if ($('#finder').open) $('#finder').close();
    window.scrollTo(0, 0);
    if (document.activeElement?.closest('[hidden]')) $('#workspace').focus({ preventScroll: true });
  }
  if (appDialog.open && (!p || editing)) appDialog.close();
  if (!p || editing) return;
  if (p.id !== projectId) {
    projectId = p.id;
    $('#retry-capture').hidden = true;
    traceNames.clear();
    evidenceReturn = null;
    activeTarget = data.run?.target ?? (p.needsChoice ? '' : (p.launchChoices[0] ?? p.targets[0]?.id));
    if (appDialog.open) appDialog.close();
    latestTrace = '';
    sourceChoice = null;
    manualTrace = false;
    if (!continuingCapture) view = 'work';
    oldPlan = '';
    surface = '';
    const applications = el('optgroup'),
      components = el('optgroup');
    applications.label = 'Applications';
    components.label = 'Project components';
    const primary = new Set(p.launchChoices);
    for (const t of p.targets.filter(
      (t) =>
        !t.blocked &&
        t.adapter !== 'source' &&
        !t.linkedPage &&
        !t.buildOutput &&
        (!(t.composeAggregate || t.composeMember) || t.id === activeTarget),
    )) {
      (primary.has(t.id) ? applications : components).append(
        new Option(
          (t.pageTitle || t.title) + ' · ' + t.kind + ' / ' + (t.programFile || t.entry),
          t.id,
        ),
      );
    }
    select.replaceChildren(...[applications, components].filter((group) => group.children.length));
    select.value = activeTarget;
    select.closest('.runtime-choice').hidden = select.options.length < 2;
    sourceProject = '';
  }
  $('#project-name').textContent = p.name;
  $('#crumb-project').textContent = p.name;
  $('#file-count').textContent = p.files.toLocaleString() + (p.files === 1 ? ' file' : ' files');
  $('#file-count').title =
    p.files +
    (p.files === 1 ? ' file' : ' files') +
    ' · ' +
    (p.bytes / 1024).toFixed(p.bytes < 10240 ? 1 : 0) +
    ' KiB captured';
  if (data.run && activeTarget !== data.run.target) {
    activeTarget = data.run.target;
    select.value = activeTarget;
  }
  $('#switch-application').hidden = !(data.run && p.launchChoices?.length > 1);
  $('#run-state').disabled = !!p.needsChoice;
  if (p.needsChoice && !data.run) {
    setSelectionSurface?.('');
    $('#add-workflow').hidden = true;
    $('#desk-recordings').hidden = !desktop || !p.recordings?.length;
    $('#run-state-label').textContent = 'Choose an application';
    $('#run-state').dataset.state = 'ready';
    $('#run-state').setAttribute('aria-label', 'Choose an application');
    if (surface !== 'choose-' + p.id) {
      surface = 'choose-' + p.id;
      work.replaceChildren(applicationPicker(p, null, chooseApplication));
      const first = work.querySelector('button');
      if (view === 'work' && !editing) first?.focus({ preventScroll: true });
    }
    setTab();
    return;
  }
  const t = selected();
  if (!t) {
    setSelectionSurface?.('');
    $('#run-state-label').textContent = 'No launch target';
    $('#run-state').setAttribute('aria-label', 'Project status · No launch target');
    plan.replaceChildren(el('p', 'subtle', 'No runnable target was detected in this folder.'));
    setTab();
    work.replaceChildren(heading('Empty folder', 'Choose a project with source or schema files.'));
    return;
  }
  const run = data.run?.target === t.id ? data.run : null;
  $('#add-workflow').hidden = !desktop || !run?.preview || !!run.api;
  $('#desk-recordings').hidden = !desktop || !p.recordings?.length;
  $('#run-state').dataset.state = run?.status ?? 'ready';
  const runLabel = run?.browserSurface
    ? 'Browser preview'
    : run?.engineIssue && run.status === 'failed'
      ? 'Sandbox unavailable'
      : run
        ? (statusNames[run.status] ?? run.status)
        : t.blocked
          ? 'Setup required'
          : t.adapter === 'source'
            ? 'Source available'
            : 'Ready';
  if ($('#run-state-label').textContent !== runLabel) $('#run-state-label').textContent = runLabel;
  $('#run-state').setAttribute('aria-label', 'Project status · ' + runLabel);
  const planKey = JSON.stringify([
    p.id,
    t.id,
    run?.dialect,
    run?.status,
    run?.resolved,
    run?.database,
    run?.security?.checks,
    run?.service,
    run?.services,
  ]);
  if (runDialog.open && planKey !== oldPlan) {
    displayPlan(t, run);
    oldPlan = planKey;
  } else if (runDialog.open) {
    const log = plan.querySelector('[data-run-log]');
    if (log && run?.output && log.textContent !== run.output) log.textContent = run.output;
  }
  setTab();
  renderWork(t, run);
  resumePicker();
  if (desktop && p.changedVersion) void refreshChangedProject(p);
  if (desktop)
    setSelectionSurface(
      work.querySelector('.pick-item')
        ? 'preview'
        : run?.api
          ? 'endpoint'
          : t.view === 'database' && run?.status === 'running'
            ? 'table'
            : '',
    );
}
$('#add-project-files').onclick = () => {
  $('[data-tab="files"]').click();
  $('#filter-source')?.focus();
};
$('#add-workflow').onclick = () => startDraftEvidence(null);
$('#choose-context').onclick = () => {
  const pick = work.querySelector('.pick-item');
  if (pick) {
    $('[data-tab="work"]').click();
    if (!pickTool.active) beginPicking({ fromDesk: true, keepDraft: true });
    return;
  }
  const routeFilter = work.querySelector('#endpoint-filter');
  if (routeFilter) {
    $('[data-tab="work"]').click();
    routeFilter.focus();
    return;
  }
  const table = work.querySelector('select[aria-label="Selected relation"]');
  if (table) {
    $('[data-tab="work"]').click();
    table.focus();
    return;
  }
  $('[data-tab="files"]').click();
  const search = $('#filter-source');
  (search?.checkVisibility() ? search : files.querySelector('.source-number[aria-current]'))?.focus();
};
function initializeFinder() {
  const dialog = $('#finder'),
    input = $('#finder-query'),
    list = $('#finder-results'),
    count = $('#finder-count');
  let revision = 0,
    timer,
    options = [],
    active = 0;
  function highlight(index, scroll = false) {
    active = index;
    for (const [i, node] of [...list.children].entries())
      node.setAttribute('aria-selected', String(i === index));
    if (!list.children[index]) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    input.setAttribute('aria-activedescendant', list.children[index].id);
    if (scroll) list.children[index].scrollIntoView({ block: 'nearest' });
  }
  function draw(rows, message) {
    options = rows;
    list.replaceChildren(
      ...rows.map((row, i) => {
        const item = el('div', 'finder-option'),
          words = el('div');
        item.id = 'finder-option-' + i;
        item.setAttribute('role', 'option');
        words.append(el('strong', '', row.label));
        if (row.detail) words.append(el('small', '', row.detail));
        item.append(glyph(row.icon), words, el('span', 'finder-kind', row.kind));
        item.onmousedown = (e) => e.preventDefault();
        item.onclick = () => choose(i);
        return item;
      }),
    );
    highlight(rows.length ? 0 : -1);
    count.textContent = message;
  }
  function choose(index) {
    const row = options[index];
    if (!row || !dialog.open) return;
    dialog.close();
    if (row.file) viewSource(row.file, row.line);
    else row.tab.click();
  }
  function search(now = false) {
    const seq = ++revision,
      identity = projectId,
      query = input.value.trim();
    const lineSuffix = query.match(/^(.+):([1-9]\d{0,8})$/);
    const needle = lineSuffix ? lineSuffix[1].trim() : query,
      line = lineSuffix ? Number(lineSuffix[2]) : 1;
    const views = [...document.querySelectorAll('[data-tab]')]
      .filter(
        (b) => !b.hidden && !lineSuffix && b.textContent.toLowerCase().includes(query.toLowerCase()),
      )
      .map((tab) => ({
        tab,
        label: tab.textContent.trim(),
        kind: 'View',
        icon: tab.querySelector('[data-icon]').dataset.icon,
      }));
    clearTimeout(timer);
    draw(views, 'Searching captured files…');
    async function getFiles() {
      try {
        const result = await api('files', { project: identity, q: needle, finder: 1 });
        if (seq !== revision || !dialog.open || identity !== projectId) return;
        const rows = result.files.slice(0, 12).map((file) => ({
          file,
          line,
          icon: 'file',
          kind: lineSuffix ? 'Line ' + line : 'File',
          label: file.split('/').at(-1),
          detail: file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : '',
        }));
        const exactFile = rows.some(
          (r) =>
            r.file.toLowerCase() === needle.toLowerCase() ||
            r.label.toLowerCase() === needle.toLowerCase(),
        );
        const all = exactFile ? [...rows, ...views] : [...views, ...rows];
        draw(
          all,
          !all.length
            ? 'No matches. Try another name or path.'
            : result.total > rows.length
              ? 'First ' + rows.length + ' of ' + result.total + ' matching files'
              : all.length + (all.length === 1 ? ' result' : ' results'),
        );
      } catch (err) {
        if (seq === revision && dialog.open) draw(views, err.message);
      }
    }
    if (now) void getFiles();
    else timer = setTimeout(getFiles, 85);
  }
  function open() {
    if (!projectId || editing || dialog.open) return;
    input.value = '';
    dialog.showModal();
    input.focus();
    search(true);
  }
  $('#find-trigger kbd').textContent = shortcut('K');
  $('#find-trigger').onclick = open;
  $('#finder-close').onclick = () => dialog.close();
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      dialog.close();
    }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    revision++;
    clearTimeout(timer);
  });
  dialog.onclick = (e) => {
    if (e.target === dialog) {
      const b = dialog.getBoundingClientRect();
      if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)
        dialog.close();
    }
  };
  input.oninput = () => search();
  input.onkeydown = (e) => {
    if (e.isComposing || !options.length) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      highlight((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length, true);
    }
  };
  window.addEventListener('keydown', (e) => {
    if (
      !e.target.closest?.('#terminal-host') &&
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === 'k' &&
      projectId &&
      !editing &&
      !e.isComposing
    ) {
      e.preventDefault();
      if (dialog.open) dialog.close();
      else open();
    }
  });
}
initializeFinder();
if (desktop) void import('./desktop-setup.js').then(({ enableDesktopSetup }) => enableDesktopSetup());
let polling = false,
  stateTag;
async function refresh() {
  if (polling || busy) return;
  polling = true;
  const seq = ++requestSeq;
  try {
    const res = await fetch('/studio-api/state', {
      headers: stateTag && !retiringPreview ? { 'if-none-match': stateTag } : {},
    });
    if (res.status === 304) {
      if (desktop && state.project?.changedVersion) void refreshChangedProject(state.project);
      return;
    }
    if (!res.ok) throw new Error('Project Studio is unavailable.');
    const d = await res.json();
    if (seq === requestSeq && !busy) {
      stateTag = res.headers.get('etag');
      apply(d);
    }
  } catch (e) {
    setFeedback(e.message);
  } finally {
    polling = false;
  }
}
welcome.inert = false;
welcome.removeAttribute('aria-busy');
await refresh();
setInterval(() => {
  if (!document.hidden) void refresh();
}, 1100);
