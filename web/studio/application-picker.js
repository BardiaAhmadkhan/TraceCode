import { el, button, glyph } from '/dom.js';

export function applicationPicker(project, active, open) {
  const panel = el('section', 'application-picker'),
    heading = el('h2', '', active ? 'Switch application' : 'Choose an application');
  panel.append(
    heading,
    el(
      'p',
      'application-picker-intro',
      'This folder contains more than one application. Which one would you like to open?',
    ),
  );
  const entries = new Map(project.targets.map((target) => [target.id, target]));
  const choices = project.launchChoices.map((id) => entries.get(id)).filter(Boolean);
  const list = el('ul', 'application-options'),
    empty = el('p', 'subtle', 'No matching applications.');
  empty.hidden = true;
  if (choices.length > 8) {
    const label = el('label', 'studio-field', 'Find an application'),
      search = el('input');
    search.type = 'search';
    label.append(search);
    panel.append(label);
    search.oninput = () => {
      const q = search.value.trim().toLocaleLowerCase();
      let matches = 0;
      for (const item of list.children) {
        item.hidden = !item.textContent.toLocaleLowerCase().includes(q);
        if (!item.hidden) matches++;
      }
      empty.hidden = !!matches;
    };
  }
  for (const t of choices) {
    const item = el('li'),
      row = button('', () => open(t.id), 'application-option');
    row.append(
      glyph(
        t.view === 'database'
          ? 'database'
          : t.view.includes('game')
            ? 'game'
            : t.view === 'console'
              ? 'terminal'
              : 'preview',
      ),
    );
    const identity = el('span', 'application-option-name');
    const label = t.pageTitle || t.title || t.kind;
    identity.append(
      el('strong', '', label),
      el(
        'code',
        '',
        t.composeSelection
          ? t.entry + ' · ' + t.composeSelection.service + ':' + t.composeSelection.port
          : t.programFile || t.entry,
      ),
    );
    const state =
      t.id === active
        ? 'Open'
        : t.id === project.lastChoice
          ? 'Last opened'
          : t.blocked
            ? 'Setup required'
            : '';
    const meta = el(
      'span',
      'application-option-type',
      [t.framework || t.kind, state].filter(Boolean).join(' · '),
    );
    row.append(identity, meta, glyph('next'));
    item.append(row);
    list.append(item);
  }
  panel.append(list, empty);
  return panel;
}
