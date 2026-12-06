const labels = {
  unchecked: 'Waiting',
  checking: 'Checking',
  needed: 'Setup needed',
  working: 'Installing',
  pending: 'To verify',
  ready: 'Ready',
};
const systems = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
export async function enableDesktopSetup() {
  const dialog = document.querySelector('#setup-dialog'),
    trigger = document.querySelector('#open-setup');
  const status = dialog.querySelector('.setup-status'),
    title = dialog.querySelector('h2');
  const description = dialog.querySelector('.setup-description'),
    notice = dialog.querySelector('.setup-notice');
  const list = dialog.querySelector('ul'),
    primary = dialog.querySelector('.setup-primary'),
    secondary = dialog.querySelector('.setup-secondary');
  const close = dialog.querySelector('.setup-close'),
    retry = dialog.querySelector('.setup-recheck');
  let timer,
    sending = false,
    serial = 0,
    lastPhase,
    previousFocus;
  const rows = new Map();
  function draw(data) {
    lastPhase = data.phase;
    const checking = data.phase === 'checking' || data.phase === 'idle',
      installing = data.phase === 'installing',
      done = data.phase === 'ready';
    const busy = checking || installing;
    title.textContent = done
      ? 'Your workspace is ready.'
      : installing
        ? 'Setting up your workspace.'
        : 'Set up your workspace.';
    description.textContent = done
      ? 'Open a project to start exploring its code.'
      : installing
        ? 'Keep TraceCode open. Your system may ask you to approve an installation.'
        : 'TraceCode checks this computer and installs the tools your projects need.';
    dialog.querySelector('.setup-platform').textContent = systems[data.platform] || 'Desktop';
    for (const step of data.steps) {
      let row = rows.get(step.id);
      if (!row) {
        row = document.createElement('li');
        const icon = document.createElement('span'),
          text = document.createElement('div'),
          name = document.createElement('strong'),
          detail = document.createElement('p'),
          state = document.createElement('span');
        icon.className = 'setup-glyph';
        icon.setAttribute('aria-hidden', 'true');
        text.append(name, detail);
        state.className = 'setup-row-state';
        row.append(icon, text, state);
        list.append(row);
        rows.set(step.id, row);
      }
      row.dataset.status = step.status;
      const [icon, text, state] = row.children;
      icon.textContent = step.status === 'ready' ? '✓' : step.status === 'needed' ? '○' : '·';
      text.firstChild.textContent = step.name;
      text.lastChild.textContent = step.detail;
      state.textContent = labels[step.status] || 'Waiting';
    }
    const count = data.steps.filter((s) => s.status === 'ready').length;
    const msg = installing
      ? 'Installing the missing tools'
      : checking
        ? 'Checking your computer'
        : count + ' of ' + data.steps.length + ' tools ready';
    if (status.textContent !== msg) status.textContent = msg;
    notice.hidden = !data.notice;
    notice.textContent = data.notice;
    primary.textContent = done
      ? 'Open TraceCode'
      : installing
        ? 'Installing…'
        : checking
          ? 'Checking…'
          : data.notice
            ? 'Continue setup'
            : 'Set up missing tools';
    primary.disabled = busy || sending;
    secondary.hidden = false;
    secondary.textContent = done
      ? 'Connect an assistant'
      : installing
        ? 'Continue in background'
        : 'Set up later';
    retry.hidden = busy || done;
    return busy;
  }
  async function request(action) {
    const response = await fetch(
      '/studio-api/desktop-setup',
      action
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-TraceCode-Studio': '1' },
            body: JSON.stringify({ action }),
          }
        : {},
    );
    if (!response.ok) throw Error('TraceCode could not reach setup. Try again.');
    return response.json();
  }
  async function refresh(action) {
    clearTimeout(timer);
    const seq = ++serial;
    try {
      const data = await request(action);
      if (seq !== serial || !dialog.open) return;
      sending = false;
      if (draw(data)) timer = setTimeout(() => void refresh(), 650);
    } catch (e) {
      if (seq !== serial || !dialog.open) return;
      sending = false;
      lastPhase = 'error';
      notice.textContent = e.message;
      notice.hidden = false;
      status.textContent = 'Connection interrupted';
      primary.textContent = 'Try again';
      primary.disabled = false;
      secondary.hidden = false;
    }
  }
  function open() {
    if (dialog.open) return;
    previousFocus = document.activeElement;
    dialog.showModal();
    title.focus();
    void refresh('check');
  }
  function leave() {
    if (lastPhase !== 'ready') void request('later').catch(() => {});
    dialog.close();
  }
  dialog.addEventListener('close', () => {
    ++serial;
    clearTimeout(timer);
    sending = false;
    (previousFocus?.isConnected && previousFocus !== document.body ? previousFocus : trigger)?.focus();
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    leave();
  });
  close.onclick = leave;
  secondary.onclick = () => {
    const finished = lastPhase === 'ready';
    leave();
    if (finished) document.querySelector('#accounts')?.click();
  };
  primary.onclick = () => {
    if (lastPhase === 'ready') return leave();
    if (sending) return;
    sending = true;
    primary.disabled = true;
    void refresh(lastPhase === 'error' ? 'check' : 'install');
  };
  retry.onclick = () => void refresh('check');
  trigger.onclick = open;
  try {
    const initial = await request();
    trigger.hidden = false;
    if (initial.firstRun && !document.querySelector('dialog[open]')) open();
  } catch {
    /* An older or browser-only host has no setup service. */
  }
}
