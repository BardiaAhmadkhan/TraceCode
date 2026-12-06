const $ = (s) => document.querySelector(s);
const labels = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Very high',
  max: 'Maximum',
  ultra: 'Ultra',
};
const empty = { mode: 'default', model: '', effort: '' };
export function createCallSettings(call, changed, report) {
  let current = null,
    serial = 0,
    loading = false,
    savedMode = 'default';
  const drafts = new Map(),
    cap = () =>
      current?.capabilities ?? {
        modes: [['default', 'Client default', 'Use the settings of your installed client.']],
        models: [],
        efforts: [],
        customModel: false,
      };
  const model = () =>
    $('#call-model').value === 'custom' ? $('#custom-model').value.trim() : $('#call-model').value;
  const get = () => ({
    mode: savedMode,
    model: model() || '',
    effort: $('#call-effort').value || '',
  });
  function options(s, entries) {
    s.replaceChildren(...entries.map(([value, title]) => new Option(title, value)));
  }
  function effort(wanted) {
    const m = cap().models.find((m) => m.id === model());
    const available = m?.efforts ?? cap().efforts;
    options($('#call-effort'), [['', 'Client default'], ...available.map((v) => [v, labels[v] ?? v])]);
    if (available.includes(wanted)) $('#call-effort').value = wanted;
    $('#call-effort').disabled = !available.length;
    $('#effort-hint').textContent = available.length
      ? 'Higher effort can take longer and use more tokens. Model and account availability apply.'
      : 'This client has no advertised effort setting.';
  }
  function render(s) {
    const c = cap();
    savedMode = ['plan', 'readonly', 'confirm'].includes(s.mode) ? s.mode : 'default';
    const permission = $('#saved-permission');
    permission.hidden = savedMode === 'default';
    const prior = { plan: 'planning', readonly: 'read-only access', confirm: 'approval before edits' };
    permission.textContent = permission.hidden
      ? ''
      : 'Your earlier preference for ' +
        prior[savedMode] +
        ' still applies to change sessions. Restore client defaults to use the client’s current permissions.';
    options($('#call-model'), [
      ['', 'Client default'],
      ...c.models.map((m) => [m.id, m.label]),
      ...(c.customModel ? [['custom', 'Enter model ID…']] : []),
    ]);
    $('#call-model').value = !s.model
      ? ''
      : c.models.some((m) => m.id === s.model)
        ? s.model
        : c.customModel
          ? 'custom'
          : '';
    $('#custom-model-label').hidden = $('#call-model').value !== 'custom';
    $('#custom-model').value = $('#custom-model-label').hidden ? '' : s.model;
    effort(s.effort);
  }
  function edit() {
    if (current) drafts.set(current.id, get());
    changed();
  }
  $('#call-model').onchange = () => {
    const keep = $('#call-effort').value;
    $('#custom-model-label').hidden = $('#call-model').value !== 'custom';
    effort(keep);
    if (!$('#custom-model-label').hidden) $('#custom-model').focus();
    edit();
  };
  $('#custom-model').oninput = edit;
  $('#call-effort').onchange = edit;
  $('#save-call-defaults').onclick = async () => {
    const who = current;
    if (!who) return;
    try {
      const saved = await call('callDefaults', { provider: who.id, settings: get() });
      if (who === current) {
        drafts.set(who.id, saved);
        report('Saved for future ' + who.label + ' sessions in TraceCode.');
      }
    } catch (e) {
      report(e.message);
    }
  };
  $('#reset-call-defaults').onclick = async () => {
    const who = current;
    if (!who) return;
    try {
      await call('callDefaults', { provider: who.id, reset: true });
      drafts.delete(who.id);
      if (who === current) {
        render(empty);
        changed();
        report('Restored ' + who.label + ' client defaults.');
      }
    } catch (e) {
      report(e.message);
    }
  };
  return {
    get,
    valid: () =>
      !loading &&
      ($('#call-model').value !== 'custom' || /^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(model())),
    async use(client, live) {
      const seq = ++serial;
      current = client;
      render(live ?? drafts.get(client?.id) ?? empty);
      loading = !!client && !live && !drafts.has(client.id);
      changed();
      if (!loading) return;
      let saved;
      try {
        saved = await call('callDefaults', { provider: client.id });
      } catch {
        saved = empty;
      }
      if (seq !== serial) return;
      loading = false;
      render(saved);
      drafts.set(client.id, get());
      changed();
    },
    summary: () => {
      const s = get();
      return (
        [s.model, ...(s.effort ? [(labels[s.effort] ?? s.effort) + ' effort'] : [])]
          .filter(Boolean)
          .join(' · ') || 'Client defaults'
      );
    },
    lock(locked) {
      $('#call-fields').disabled = locked || !current?.available || loading;
      $('#locked-settings').hidden = !locked;
    },
  };
}
