import { el, button } from '/dom.js';
const $ = (s) => document.querySelector(s);
import { workflowMatrix } from './evidence-navigation.js';
import { workflowLabel } from './selection-attachments.js';
export function createWorkflowRecorder({
  current,
  post,
  attach,
  returnToDesk,
  closeEvidence,
  flush,
  inspect,
  feedback,
}) {
  const bar = $('#draft-recording'),
    title = $('#recording-title'),
    message = $('#recording-message'),
    list = $('#workflow-steps'),
    details = $('#workflow-list'),
    summary = details.querySelector('summary'),
    finish = $('#attach-recording'),
    cancel = $('#return-draft');
  let rec = null,
    starting = false;
  function send(r, type) {
    const frame = $('#application-frame');
    frame?.contentWindow?.postMessage({ type, id: r.id }, r.origin);
  }
  function paint() {
    bar.hidden = !rec;
    const launch = $('.record-workflow');
    if (launch) {
      launch.disabled = starting;
      launch.textContent = current().activeWorkflow && !rec ? 'Resume recording' : 'Record workflow';
      launch.hidden = !!rec;
    }
    for (const b of document.querySelectorAll('.pick-item'))
      if (rec) b.hidden = true;
      else if (!document.querySelector('.pick-tray')) b.hidden = false;
    $('#save-workflow').hidden = !rec?.result;
    if (!rec) return;
    const review = !!rec.result,
      steps = rec.steps,
      n = steps.length;
    title.textContent = review ? 'Recorded workflow' : 'Recording workflow';
    message.textContent =
      rec.error ||
      (review
        ? 'Review the steps, then bring their code to the coding desk.'
        : !rec.ready
          ? 'Connecting to the preview…'
          : n
            ? 'Latest step · ' + steps.at(-1).label
            : 'Use the project as you normally would.');
    if (rec.overflow)
      message.textContent = 'The first 64 steps were kept. Finish this recording to start another.';
    const count = n + ' ' + (n === 1 ? 'step' : 'steps');
    summary.textContent = count + ' recorded';
    details.hidden = !n;
    const stamp = (review ? 'review:' : '') + steps.map((s) => s.traceId).join('|');
    if (list.dataset.stamp !== stamp) {
      list.dataset.stamp = stamp;
      list.parentElement.querySelector('.workflow-matrix')?.remove();
      const matrix = review ? workflowMatrix(steps, inspect) : null;
      list.hidden = !!matrix;
      if (matrix) {
        list.replaceChildren();
        list.after(matrix);
      } else
        list.replaceChildren(
          ...steps.map((step) => {
            const li = el('li');
            if (review) {
              const b = button(step.label, () => inspect(step.traceId), 'text-act');
              b.title = 'Inspect this recorded step';
              b.dataset.inspectTrace = step.traceId;
              const action = /^(Click|Edit|Change|Submit) (.+)$/.exec(step.label);
              if (action) {
                b.classList.add('workflow-step-action');
                b.replaceChildren(
                  el('span', 'workflow-step-verb', action[1] + ' '),
                  el('span', 'workflow-step-name', action[2]),
                );
              }
              li.append(
                b,
                el(
                  'small',
                  'workflow-step-detail',
                  step.operations +
                    (step.operations === 1 ? ' operation · ' : ' operations · ') +
                    step.layers
                      .map(
                        (l) =>
                          ({
                            ui: 'Interface',
                            http: 'Request',
                            server: 'Backend',
                            database: 'Database',
                          })[l] ?? l,
                      )
                      .join(', '),
                ),
              );
            } else li.textContent = step.label;
            return li;
          }),
        );
    }
    if (review && !rec.overflow) {
      const files = new Set(steps.flatMap((s) => s.files ?? []));
      message.textContent =
        files.size +
        ' source ' +
        (files.size === 1 ? 'file' : 'files') +
        ' observed. Select a step to inspect its evidence.';
    }
    if (rec.incomplete)
      message.textContent = 'Some evidence could not be saved. Only confirmed steps will be attached.';
    if (rec.busy) message.textContent = 'Waiting for recorded operations to finish…';
    finish.textContent = review
      ? 'Use workflow'
      : rec.fromDesk
        ? 'Attach recording'
        : 'Finish recording';
    finish.disabled = rec.busy || (!review && (!n || !rec.ready));
    cancel.textContent = rec.fromDesk
      ? 'Return to draft'
      : review
        ? 'Close review'
        : 'Cancel recording';
  }
  function reset() {
    const r = rec;
    rec = null;
    try {
      sessionStorage.removeItem('tracecode.workflow');
    } catch {}
    details.open = false;
    list.replaceChildren();
    list.parentElement.querySelector('.workflow-matrix')?.remove();
    list.hidden = false;
    delete list.dataset.stamp;
    paint();
    return r;
  }
  function request(r, action) {
    return post('workflow', {
      project: r.project,
      run: r.run,
      id: r.id,
      action,
      incomplete: !!r.incomplete,
    });
  }
  async function start(fromDesk = false) {
    const { project, run, origin } = current();
    if (starting || rec || !project || !origin) return;
    starting = true;
    paint();
    const restoring = current().activeWorkflow;
    const r = {
      project,
      run,
      origin,
      fromDesk,
      steps: [],
      id: restoring?.id ?? crypto.randomUUID(),
      ready: false,
      busy: false,
    };
    try {
      let data = restoring;
      if (!data) {
        try {
          data = await request(r, 'start');
        } catch (e) {
          if (current().run !== run) throw e;
          data = await request(r, 'start');
        }
      }
      r.steps = data.steps ?? [];
      r.overflow = data.overflow;
      r.id = data.id;
      if (
        project !== current().project ||
        run !== current().run ||
        !$('#application-frame')?.isConnected
      ) {
        await request(r, 'cancel');
        return;
      }
      rec = r;
      try {
        sessionStorage.setItem(
          'tracecode.workflow',
          JSON.stringify({ id: r.id, project, run, fromDesk }),
        );
      } catch {}
      closeEvidence();
      paint();
      send(r, 'tracecode.workflow-start');
      message.focus({ preventScroll: true });
    } catch (e) {
      feedback(e.message);
    } finally {
      starting = false;
      paint();
    }
  }
  function sync(data) {
    const trigger = $('.record-workflow');
    if (trigger && !rec) trigger.textContent = data ? 'Resume recording' : 'Record workflow';
    if (!rec && data) {
      let saved;
      try {
        saved = JSON.parse(sessionStorage.getItem('tracecode.workflow'));
      } catch {}
      const c = current();
      if (saved?.id === data.id && saved.run === c.run && saved.project === c.project && c.origin) {
        rec = { ...saved, origin: c.origin, ready: false, busy: false, steps: data.steps };
        closeEvidence();
        send(rec, 'tracecode.workflow-start');
      }
    }
    const r = rec;
    if (r?.result) {
      if (trigger && !trigger.hidden) paint();
      return;
    }
    if (!r || !data || data.id !== r.id) return;
    r.steps = data.steps;
    r.overflow = data.overflow;
    paint();
  }
  function leave() {
    const r = reset();
    if (!r) return;
    if (!r.result) send(r, 'tracecode.workflow-stop');
    r.drain?.();
    if (!r.result && r.id) void request(r, 'cancel').catch(() => {});
  }
  function receive(e) {
    const r = rec,
      m = e.data;
    if (!r || r.result || r.origin !== e.origin || e.source !== $('#application-frame')?.contentWindow)
      return;
    if (m?.type === 'tracecode.workflow-document') {
      if (!r.busy) send(r, 'tracecode.workflow-start');
    }
    if (m?.id !== r.id) return;
    if (m.type === 'tracecode.workflow-ready') {
      r.ready = true;
      r.disconnected = false;
      paint();
    }
    if (m.type === 'tracecode.workflow-gap') r.incomplete = true;
    if (m.type === 'tracecode.workflow-drained') r.drain?.();
  }
  function use(r, stay = false) {
    reset();
    attach(
      r.result.selection,
      { label: workflowLabel(r.steps), evidence: 'workflow', keepDraft: true },
      r.fromDesk,
      stay,
    );
  }
  $('#save-workflow').onclick = () => {
    if (rec?.result && !rec.busy) use(rec, true);
  };
  finish.onclick = async () => {
    const r = rec;
    if (!r || r.busy) return;
    if (r.result) {
      use(r);
      return;
    }
    r.busy = true;
    r.error = '';
    paint();
    try {
      if (!r.disconnected)
        await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(Error('The preview is still saving its steps. Try finishing again.')),
            9500,
          );
          r.drain = () => {
            clearTimeout(timer);
            resolve();
          };
          send(r, 'tracecode.workflow-stop');
        });
      if (rec !== r) return;
      await flush(r.run);
      if (rec !== r) return;
      const data = await request(r, 'finish');
      if (rec !== r) return;
      r.result = data;
      r.steps = data.steps;
      r.overflow = data.overflow;
      if (r.fromDesk) {
        use(r);
        return;
      }
      details.open = true;
    } catch (e) {
      if (rec === r) {
        r.error = e.message;
        send(r, 'tracecode.workflow-start');
      }
    } finally {
      if (rec === r) {
        r.drain = null;
        r.busy = false;
        paint();
      }
    }
  };
  cancel.onclick = () => {
    const r = rec;
    leave();
    if (r?.fromDesk) returnToDesk();
    else $('.record-workflow')?.focus();
  };
  return {
    start,
    sync,
    leave,
    receive,
    disconnected: () => {
      if (rec && !rec.result) {
        rec.disconnected = true;
        rec.incomplete = true;
        rec.ready = true;
        rec.drain?.();
        paint();
      }
    },
    gap: () => {
      if (rec && !rec.result) {
        rec.incomplete = true;
        paint();
      }
    },
    recording: () => starting || !!(rec && !rec.result),
    transferReview(project, run, recordings) {
      if (!rec?.result) return;
      if (!run || !recordings?.some((w) => w.id === rec.id)) {
        leave();
        return;
      }
      rec.project = project;
      rec.run = run.id;
      rec.origin = run.preview ?? rec.origin;
      paint();
    },
    active: () => !!rec,
    project: () => rec?.project,
    run: () => rec?.run,
  };
}
