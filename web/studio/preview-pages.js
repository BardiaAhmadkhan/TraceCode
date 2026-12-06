import { pageNavigator } from './page-navigator.js';
import { pageAddress } from './page-address.js';

export function mountPreviewPages({
  frame,
  toolbar,
  project,
  run,
  api,
  onSource,
  canSwitch,
  feedback,
  workflowGap,
  disconnected,
}) {
  let dock,
    session,
    peerReady = false,
    alive = true,
    declaredPromise,
    toolsStamp = '',
    observing;
  const app = run.preview;
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'text-act';
  back.textContent = 'Return to embedded preview';
  back.hidden = true;
  const peer = () => dock || frame;
  const peerOrigin = () => (dock ? new URL(session.dock).origin : app);
  function send(m) {
    peer().contentWindow?.postMessage(m, peerOrigin());
  }
  function declared() {
    return (declaredPromise ??= api('pages', { project, run: run.id }).catch((e) => {
      declaredPromise = null;
      throw e;
    }));
  }
  let loaded = false;
  let guidePromise;
  const guide = () =>
    (guidePromise ??= api('page-guide', { project, run: run.id }).catch((e) => {
      guidePromise = null;
      throw e;
    }));
  function openGuide() {
    void guide()
      .then((g) => {
        if (g && alive) onSource(g.file, g.line);
      })
      .catch(() => feedback('Project setup notes are unavailable.'));
  }
  const navigator = pageNavigator({
    send,
    declared,
    onSource,
    guide,
    openGuide,
    canSession: () => !!dock || canSwitch(),
    homePath: new URL(run.previewEntry || app).pathname,
    onSession: activate,
    navigate(route, extra) {
      if (dock || (extra.key && loaded)) send({ type: 'tracecode.page-open', route, ...extra });
      else {
        loaded = false;
        frame.src = app + route;
      }
    },
  });
  toolbar.prepend(navigator.trigger);
  toolbar.append(back);
  const gate = document.createElement('div');
  gate.className = 'page-access-row';
  gate.append(navigator.help);
  frame.before(gate);
  void api('page-session', { project, run: run.id })
    .then((s) => {
      if (!alive) return;
      session = s;
      navigator.setSession(s.window);
    })
    .catch(() => {});
  function tools() {
    const items = [];
    for (const [id, selector] of Object.entries({
      pick: '.pick-item',
      record: '.record-workflow',
      save: '[data-page-pick=save]',
      finishPick: '[data-page-pick=done]',
      cancelPick: '[data-page-pick=cancel]',
      browse: '[data-page-pick=browse]',
      finishWorkflow: '#attach-recording',
      cancelWorkflow: '#return-draft',
    })) {
      if (id === 'record' && document.querySelector('.pick-tray')) continue;
      const el = document.querySelector(selector);
      if (!el || el.hidden || el.closest('[hidden]')) continue;
      items.push({
        id,
        selector,
        el,
        label: el.textContent.trim(),
        disabled: el.disabled,
        primary: el.classList.contains('primary'),
      });
    }
    return items;
  }
  function model() {
    return tools().map(({ id, label, disabled, primary }) => ({ id, label, disabled, primary }));
  }
  function pushTools() {
    if (!dock || !peerReady) return;
    const items = model(),
      stamp = JSON.stringify(items);
    if (stamp === toolsStamp) return;
    toolsStamp = stamp;
    send({ type: 'tracecode.session-tools', tools: items });
  }
  function configure() {
    if (alive && dock)
      send({
        type: 'tracecode.session-config',
        home: new URL(run.previewEntry || app).pathname,
        path: navigator.startPath() || pageAddress(new URL(run.previewEntry || app).pathname) || '/',
        tools: model(),
      });
  }
  function activate() {
    if (!alive || !session) return false;
    if (dock) {
      void configure();
      return true;
    }
    if (!canSwitch()) {
      feedback('Save or finish the current selection or recording before switching windows.');
      return false;
    }
    dock = document.createElement('iframe');
    dock.id = frame.id;
    frame.removeAttribute('id');
    frame.hidden = true;
    dock.title = 'Connection to the project session window';
    dock.className = 'session-dock';
    dock.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    dock.setAttribute('allow', 'cross-origin-isolated');
    dock.src = session.dock;
    frame.after(dock);
    back.hidden = false;
    observing = new MutationObserver(pushTools);
    observing.observe(toolbar.parentElement.parentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden'],
      childList: true,
      characterData: true,
    });
    // Studio views hide their tools, so a view change also changes the window's toolbar.
    observing.observe(document.body, { attributes: true, attributeFilter: ['data-view'] });
    const recorder = document.querySelector('#draft-recording');
    if (recorder)
      observing.observe(recorder, {
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'hidden'],
        childList: true,
        characterData: true,
      });
    return true;
  }
  function restore() {
    if (!dock) return;
    if (!canSwitch()) {
      feedback('Finish or cancel the current selection or recording before returning.');
      return;
    }
    observing?.disconnect();
    dock.remove();
    dock = null;
    peerReady = false;
    toolsStamp = '';
    back.hidden = true;
    frame.id = 'application-frame';
    frame.hidden = false;
    send({ type: 'tracecode.page-status' });
    navigator.trigger.focus();
  }
  function receive(e) {
    if (!alive || e.source !== peer().contentWindow || e.origin !== peerOrigin()) return false;
    const m = e.data;
    if (typeof m?.type !== 'string') return false;
    if (dock && m?.type === 'tracecode.session-connected') {
      peerReady = true;
      void configure();
      return true;
    }
    if (dock && m?.type === 'tracecode.session-left') {
      peerReady = false;
      disconnected();
      return true;
    }
    if (dock && m?.type === 'tracecode.session-load') {
      dock.dispatchEvent(new Event('load'));
      return true;
    }
    if (dock && m?.type === 'tracecode.session-gap') {
      workflowGap();
      feedback('Some session events could not be delivered. Review the recorded steps.');
      return true;
    }
    if (dock && m?.type === 'tracecode.session-guide') {
      openGuide();
      return true;
    }
    if (dock && m?.type === 'tracecode.session-source') {
      void declared()
        .then((pages) => {
          const row = pages.find((r) => r.path === m.path);
          if (alive && row?.file) onSource(row.file, row.line || 1);
        })
        .catch(() => feedback('Page source is unavailable.'));
      return true;
    }
    if (m?.type === 'tracecode.page-external') {
      feedback(
        'This step needs an external service. Use the project’s development provider or inspect its page source in Pages.',
      );
      return true;
    }
    if (dock && m?.type === 'tracecode.session-action') {
      const item = tools().find((x) => x.id === m.action);
      if (item && !item.disabled) item.el.click();
      pushTools();
      return true;
    }
    if (m?.type === 'tracecode.page-location') loaded = true;
    if (m.type.startsWith('tracecode.page-')) {
      navigator.receive(m);
      return true;
    }
    return false;
  }
  function initial() {
    loaded = false;
    frame.contentWindow?.postMessage({ type: 'tracecode.page-status' }, app);
  }
  frame.addEventListener('load', initial);
  initial();
  back.onclick = restore;
  return {
    origin: peerOrigin,
    receive,
    hint(value) {
      navigator.hint(!!value && !dock);
    },
    // Tells a connected session window that its finished choice reached TraceCode.
    handoff() {
      if (!alive || !dock || !peerReady) return false;
      send({ type: 'tracecode.session-handoff' });
      return true;
    },
    dispose() {
      alive = false;
      observing?.disconnect();
      frame.removeEventListener('load', initial);
      navigator.dispose();
    },
  };
}
