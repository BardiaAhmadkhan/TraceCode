import { pageAddress, pageName, localPageInput } from './page-address.js';
const node = (tag, txt) => {
  const n = document.createElement(tag);
  if (txt != null) n.textContent = txt;
  return n;
};
export function pageNavigator({
  send,
  navigate,
  declared,
  onSession,
  onSource,
  guide,
  openGuide,
  homePath = '/',
  canSession = () => true,
}) {
  const trigger = node('button', 'Pages');
  trigger.type = 'button';
  trigger.className = 'quiet page-menu';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.title = 'Browse pages in this application';
  const help = node('span');
  help.className = 'page-access';
  help.hidden = true;
  const dialog = node('dialog');
  dialog.className = 'pages-dialog';
  dialog.setAttribute('aria-label', 'App pages');
  const head = node('header'),
    intro = node('div'),
    title = node('h2', 'App pages'),
    lede = node('p', 'Go to any page or part of the app in the preview.'),
    close = node('button', 'Close');
  close.className = 'quiet';
  lede.className = 'page-lede';
  intro.append(title, lede);
  head.append(intro, close);
  const form = node('form'),
    label = node('label'),
    labelText = node('span', 'Find a page'),
    input = node('input');
  label.className = 'page-find';
  labelText.className = 'page-find-label';
  input.type = 'search';
  input.placeholder = 'Search pages, or type a path like /settings';
  input.autocomplete = 'off';
  label.append(labelText, input);
  form.append(label);
  const current = node('div'),
    list = node('div'),
    status = node('p'),
    actions = node('footer');
  current.className = 'page-now';
  list.className = 'page-results';
  status.className = 'page-message';
  status.setAttribute('role', 'status');
  dialog.append(head, form, current, list, status, actions);
  const opened = new Map();
  let where = null,
    gate = false,
    denied = 0,
    usesSession = false,
    docId = null,
    links = [],
    controls = [],
    total = 0,
    query = null,
    offset = 0,
    data = [],
    disposed = false,
    request = 0,
    asked = null,
    sourceError = '',
    searchTimer,
    maxShown = 60;
  const accessAction = node('a', 'Open sign-in window');
  accessAction.className = 'text-act';
  help.append(node('span', 'Signing in? '), accessAction);
  const notes = node('button', 'Setup notes');
  notes.type = 'button';
  notes.className = 'text-act page-guide';
  notes.setAttribute('aria-label', 'Open project setup notes');
  notes.hidden = true;
  notes.onclick = () => {
    dialog.close();
    openGuide?.();
  };
  actions.append(notes);
  const syncFooter = () => {
    actions.hidden = !onSession && notes.hidden;
  };
  let sessionLink, sessionUrl;
  function updateLink() {
    if (!sessionLink) return;
    for (const a of [sessionLink, accessAction]) {
      if (sessionUrl && canSession()) {
        a.href = sessionUrl;
        a.target = '_blank';
        a.removeAttribute('aria-disabled');
      } else {
        a.removeAttribute('href');
        a.removeAttribute('target');
        a.setAttribute('aria-disabled', 'true');
      }
    }
  }
  function paintHelp() {
    help.hidden = (!gate && !usesSession && !denied) || !onSession;
    help.firstChild.textContent =
      denied === 403
        ? 'The app declined this page. '
        : gate
          ? 'This page needs a sign-in. '
          : 'This app remembers you between pages. ';
    accessAction.textContent = gate ? 'Open sign-in window' : 'Open in a separate window';
  }
  function activate(event) {
    if (!sessionLink?.href || onSession?.() === false) {
      event.preventDefault();
      return;
    }
    dialog.close();
  }
  if (onSession) {
    sessionLink = node('a', 'Open in a separate window');
    sessionLink.className = 'quiet session-launch';
    for (const a of [sessionLink, accessAction]) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.onclick = activate;
      a.onpointerdown = a.onfocus = updateLink;
    }
    const session = node('div');
    session.className = 'page-session';
    session.append(node('span', 'Signing in or filling a long form?'), sessionLink);
    actions.append(session);
  }
  syncFooter();
  function askLinks() {
    links = [];
    controls = [];
    offset = 0;
    total = 0;
    query = crypto.randomUUID();
    send({ type: 'tracecode.page-list', query, filter: input.value.trim(), offset: 0 });
  }
  function go(item) {
    const route = item.manual ? localPageInput(item.path) : pageAddress(item.path);
    if (!route) return;
    asked = pageAddress(route);
    dialog.close();
    navigate(route, item.key ? { key: item.key, documentId: docId, query } : {});
  }
  function sourceButton(item) {
    const source = node('button', 'View code');
    source.type = 'button';
    source.className = 'text-act page-source';
    source.setAttribute('aria-label', 'View source for ' + item.path);
    source.onclick = () => {
      dialog.close();
      onSource(item.file, item.line || 1, item.path);
    };
    return source;
  }
  // The page in the preview is shown once, at the top, instead of repeating in the lists.
  function paintNow(definitions) {
    const label = node('span', 'Now showing');
    label.className = 'page-now-label';
    const text = node('div');
    text.className = 'page-now-text';
    if (!where) {
      text.append(node('strong', 'A view without its own address'));
      text.append(node('small', 'Use the app to continue from here.'));
      current.replaceChildren(label, text);
      return;
    }
    const info = { ...definitions.get(where), path: where };
    text.append(node('strong', info.label || pageName(where)), node('code', where));
    current.replaceChildren(label, text);
    if (onSource && (info.file || info.hasSource)) current.append(sourceButton(info));
  }
  // A link to another spot on the same document is a section, not a separate page.
  // Hash routes such as /#/settings are pages of a single-page app.
  function sectionOfCurrent(path) {
    if (!where) return false;
    const mark = path.indexOf('#');
    if (mark < 0) return false;
    const fragment = path.slice(mark + 1);
    return path.slice(0, mark) === where.split('#')[0] && !/^[!/]/.test(fragment);
  }
  function paint() {
    if (!dialog.open) return;
    const str = input.value.trim(),
      term = str.toLocaleLowerCase(),
      seen = new Set(where ? [where] : []),
      frag = document.createDocumentFragment();
    let hits = 0;
    function group(name, items) {
      const section = node('section'),
        rows = node('ul');
      let count = 0;
      for (const item of items) {
        if (
          seen.has(item.path) ||
          (!item.manual &&
            !item.path.toLocaleLowerCase().includes(term) &&
            !item.label?.toLocaleLowerCase().includes(term))
        )
          continue;
        seen.add(item.path);
        hits++;
        if (++count > maxShown) continue;
        const li = node('li'),
          btn = node(item.pattern ? 'div' : 'button'),
          names = node('span');
        names.append(node('strong', item.label || pageName(item.path)), node('code', item.path));
        btn.append(names);
        if (item.pattern) {
          btn.className = 'page-template';
          btn.append(node('small', 'Open an item in the app'));
        } else {
          btn.type = 'button';
          btn.className = 'page-choice';
          const state = node('span', item.path === where ? 'Current' : '→');
          state.className = item.path === where ? 'page-state page-here' : 'page-state';
          btn.append(state);
          btn.onclick = () => go(item);
        }
        li.append(btn);
        if (onSource && (item.file || item.hasSource)) li.append(sourceButton(item));
        rows.append(li);
      }
      if (rows.childElementCount) {
        section.append(node('h3', name), rows);
        if (count > maxShown) {
          const more = node('button', 'Show more · ' + (count - maxShown) + ' remaining');
          more.type = 'button';
          more.className = 'text-act';
          more.onclick = () => {
            maxShown += 60;
            paint();
          };
          section.append(more);
        }
        frag.append(section);
      }
    }
    const definitions = new Map(data.map((row) => [row.path, row]));
    paintNow(definitions);
    const manual = str.startsWith('/') ? localPageInput(str) : null;
    if (manual && !links.some((l) => l.route === manual) && !data.some((i) => i.path === manual))
      group('Go to this path', [{ path: manual, label: 'Open this path', manual: true }]);
    if (asked && where !== asked && !gate && !str) group('Continue your visit', [{ path: asked }]);
    const views = controls.filter((c) => !term || c.label.toLocaleLowerCase().includes(term));
    if (views.length) {
      const section = node('section'),
        rows = node('ul');
      section.append(node('h3', 'On this page'), rows);
      for (const c of views) {
        const li = node('li'),
          b = node('button');
        b.type = 'button';
        b.className = 'page-choice';
        const state = node('span', c.selected ? 'Current' : 'Open');
        state.className = c.selected ? 'page-state page-here' : 'page-state';
        b.append(node('strong', c.label), state);
        b.onclick = () => {
          dialog.close();
          send({
            type: 'tracecode.page-control',
            key: c.key,
            label: c.label,
            query,
            documentId: docId,
          });
        };
        li.append(b);
        rows.append(li);
        hits++;
      }
      frag.append(section);
    }
    const linked = links.map((l) => ({ ...definitions.get(l.route), path: l.route, key: l.key }));
    group(
      'Sections of this page',
      linked.filter((l) => sectionOfCurrent(l.path)),
    );
    group(
      'Linked pages',
      linked.filter((l) => !sectionOfCurrent(l.path)),
    );
    group(
      'Recently visited',
      [...opened.keys()]
        .reverse()
        .filter((s) => s !== where)
        .map((path) => ({ ...definitions.get(path), path })),
    );
    group('Other pages in this project', data);
    if (!seen.has(homePath)) group('Start page', [{ path: homePath, label: 'Home' }]);
    if (total > links.length) {
      const more = node('button', 'Show more links');
      more.type = 'button';
      more.className = 'text-act';
      more.onclick = () =>
        send({ type: 'tracecode.page-list', query, filter: str, offset: links.length });
      frag.append(more);
    }
    list.replaceChildren(frag);
    status.textContent =
      str.startsWith('/') && !manual
        ? 'Enter a local page path. Follow private or one-time links inside the app.'
        : !hits
          ? sourceError ||
            (str
              ? 'No matching pages. Try another word, or type a path that starts with /.'
              : 'No other pages found yet. Follow a link in the app, or type a path above.')
          : sourceError;
  }
  async function open() {
    if (!dialog.isConnected) document.body.append(dialog);
    input.value = '';
    maxShown = 60;
    updateLink();
    dialog.showModal();
    if (guide)
      void guide()
        .then((g) => {
          if (disposed) return;
          notes.hidden = !g;
          syncFooter();
        })
        .catch(() => {});
    input.focus();
    sourceError = '';
    askLinks();
    paint();
    const id = ++request;
    try {
      const result = await declared();
      if (!disposed && request === id) {
        data = result;
        paint();
      }
    } catch {
      if (!disposed && request === id) {
        sourceError = 'Project page definitions could not be loaded. You can still browse the app.';
        paint();
      }
    }
  }
  function receive(m) {
    if (m?.type === 'tracecode.page-intent') {
      asked = pageAddress(m.route);
      return;
    }
    if (m?.type === 'tracecode.page-location') {
      if (typeof m.documentId !== 'string' || !/^[0-9a-f-]{36}$/.test(m.documentId)) return;
      const changedDocument = m.documentId !== docId;
      docId = m.documentId;
      denied = [401, 403].includes(m.denied) ? m.denied : 0;
      gate = m.access === true || denied === 401;
      paintHelp();
      where = pageAddress(m.route);
      if (where) {
        opened.delete(where);
        opened.set(where, true);
        if (opened.size > 80) opened.delete(opened.keys().next().value);
      }
      if (asked === where) asked = null;
      if (asked && gate) help.firstChild.textContent = 'Sign in to continue to your page. ';
      trigger.title = where ? 'Browse app pages · ' + where : 'Browse app pages';
      if (dialog.open && changedDocument) askLinks();
      paint();
    } else if (
      m?.type === 'tracecode.page-links' &&
      m.query === query &&
      m.documentId === docId &&
      Array.isArray(m.choices)
    ) {
      const batch = m.choices.filter(
        (s) => pageAddress(s?.route) === s?.route && typeof s?.key === 'string' && s.key.length === 36,
      );
      if (m.offset === 0) {
        links = batch;
        controls = Array.isArray(m.controls)
          ? m.controls
              .filter(
                (c) =>
                  typeof c?.label === 'string' &&
                  c.label.length <= 80 &&
                  typeof c?.key === 'string' &&
                  c.key.length === 36,
              )
              .slice(0, 60)
          : [];
      } else if (m.offset === links.length) links.push(...batch);
      else return;
      total = Number.isSafeInteger(m.total) ? m.total : links.length;
      paint();
    } else if (m?.type === 'tracecode.page-stale') {
      sourceError = 'That link changed. Open Pages to find it again.';
      if (dialog.open) askLinks();
      paint();
    }
  }
  trigger.onclick = open;
  close.onclick = () => dialog.close();
  dialog.addEventListener('close', () => trigger.focus({ preventScroll: true }));
  input.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      askLinks();
      paint();
    }, 100);
    paint();
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const route = localPageInput(input.value.trim());
    if (route) go({ path: route, manual: true });
    else list.querySelector('.page-choice')?.click();
  };
  return {
    trigger,
    help,
    receive,
    current: () => where,
    startPath: () => asked || where,
    open,
    setSession(url) {
      sessionUrl = url;
      updateLink();
    },
    hint(value) {
      if (value !== usesSession) {
        usesSession = value;
        paintHelp();
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(searchTimer);
      dialog.remove();
    },
  };
}
