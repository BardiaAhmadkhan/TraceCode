import { renderProse } from './assistant-prose.js';
import { el, button, glyph } from '/dom.js';
import { assistantCharacter } from './assistant-character.js';
import { createReplyWait } from './reply-wait.js';
const $ = (s) => document.querySelector(s);
const providerName = (id) => (id === 'claude' ? 'Claude Code' : 'Codex');
const time = (n) =>
  new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(n);
function message(text, sources, open) {
  return renderProse(text, ({ file, line, column, label }) => {
    const ref =
      file &&
      sources?.find(
        (s) =>
          s.file === file && line >= s.first && line <= s.last && (!s.citation || s.column === column),
      );
    if (ref) {
      const cite = button(label, () => open(file, line, ref.citation, cite), 'chat-citation');
      cite.dataset.citationKey = JSON.stringify([file, line, column, ref.citation]);
      cite.title = 'Open ' + label;
      return cite;
    }
  });
}
export function createChatView({ call, state, openSource, review, changed, notice }) {
  const log = $('#chat-log'),
    scroll = $('#chat-scroll'),
    records = new Map(),
    nodes = new Map();
  let retry = null,
    project = '',
    provider = '',
    generation = 0,
    timer,
    busy = false,
    live = null,
    checking = false,
    liveStamp = '',
    pinned = true;
  const waiting = createReplyWait(() => {
    $('#chat-announcement').textContent = providerName(provider) + ' is working on your message.';
  });
  scroll.addEventListener(
    'scroll',
    () => {
      pinned = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
    },
    { passive: true },
  );
  new ResizeObserver(() => {
    if (pinned) scroll.scrollTop = scroll.scrollHeight;
  }).observe(log);
  function url(asset, download = false) {
    return (
      '/studio-api/chat-media?' +
      new URLSearchParams({ project, id: asset.id, ...(download && { download: '1' }) })
    );
  }
  function asset(item) {
    const figure = el('figure', 'chat-attachment'),
      kind = item.mediaKind ?? item.kind;
    figure.dataset.format = kind;
    let preview;
    if (kind === 'image') {
      preview = el('img');
      preview.src = url(item);
      preview.alt = item.caption || item.name;
      preview.loading = 'lazy';
      const full = button(
        '',
        () => {
          const d = $('#chat-media-dialog');
          $('#chat-media-title').textContent = item.caption || item.name;
          const img = el('img');
          img.src = url(item);
          img.alt = item.caption || item.name;
          $('#chat-media-content').replaceChildren(img);
          d.showModal();
        },
        'chat-image-button',
      );
      full.setAttribute('aria-label', 'Enlarge ' + item.name);
      full.append(preview);
      figure.append(full);
    } else if (kind === 'video' || kind === 'audio') {
      preview = el(kind);
      preview.src = url(item);
      preview.controls = true;
      preview.preload = 'metadata';
      preview.setAttribute('aria-label', item.caption || item.name);
      figure.append(preview);
    }
    if (preview)
      preview.addEventListener('error', () => {
        const p = el('p', 'chat-file-help', 'The preview is unavailable. You can save the attachment.');
        if (!figure.querySelector('.chat-file-help')) figure.append(p);
      });
    const cap = el('figcaption'),
      name = el('span', '', item.caption || item.name),
      save = el('a', '', 'Save ' + (kind === 'file' ? 'file' : kind));
    save.href = url(item, true);
    save.download = item.name;
    cap.append(name, save);
    figure.append(cap);
    return figure;
  }
  function excerptLines(variant, line, navigate) {
    const lines = el('div', 'chat-source-lines');
    lines.tabIndex = 0;
    lines.setAttribute('role', 'region');
    lines.setAttribute('aria-label', 'Observed source excerpt');
    for (const row of variant.lines) {
      const item = el('div', 'chat-source-row'),
        code = el('code');
      item.dataset.focus = String(row.line === line);
      if (row.column > 1) code.append('…');
      if (row.highlight) {
        const { start, length } = row.highlight;
        code.append(
          row.text.slice(0, start),
          el('mark', '', row.text.slice(start, start + length)),
          row.text.slice(start + length),
        );
      } else code.append(row.text);
      if (!row.completeEnd) code.append('…');
      const point = navigate && row.point ? row.point : row.column;
      const position = String(row.line) + (point > 1 ? ' · col ' + point : '');
      const location =
        navigate && row.point
          ? button(position, () => navigate(row.point), 'text-act chat-source-number')
          : el('span', 'chat-source-number', position);
      if (navigate && row.point)
        location.setAttribute('aria-label', 'Open line ' + row.line + ', column ' + row.point);
      item.append(location, code);
      lines.append(item);
    }
    if (variant.positions > 4)
      lines.append(
        el('p', '', 'Showing 4 of ' + variant.positions + ' observed locations on this line.'),
      );
    return lines;
  }
  let sourceReturn;
  function showExcerpt(ref) {
    const dialog = $('#chat-source-dialog'),
      content = $('#chat-source-content');
    $('#chat-source-name').textContent =
      ref.file + ' · Line ' + ref.line + (ref.column ? ', column ' + ref.column : '');
    const [latest, ...others] = ref.variants.toReversed();
    const owner = project;
    const navigate = ref.current
      ? (column) => {
          dialog.close();
          if (project === owner) void openSource(ref.file, ref.line, column);
        }
      : null;
    content.replaceChildren(excerptLines(latest, ref.line, navigate));
    if (others.length) {
      const more = el('details', 'chat-source-others');
      more.append(
        el(
          'summary',
          '',
          others.length === 1 ? 'Another observed revision' : 'Other observed revisions',
        ),
      );
      for (const variant of others) more.append(excerptLines(variant, ref.line));
      content.append(more);
    }
    if (ref.omitted) content.append(el('p', '', 'Showing the three most recently observed revisions.'));
    if (!dialog.open) dialog.showModal();
  }
  function block(b, turn) {
    if (b.kind === 'text')
      return message(b.text, b.sources ?? turn.sources, async (file, line, citation, trigger) => {
        const current = project;
        try {
          const ref = await call('chatSource', { project, turn: turn.id, file, line, citation });
          if (current !== project) return;
          if (ref.kind === 'excerpt') {
            sourceReturn = {
              project,
              provider,
              turn: turn.id,
              key: trigger.dataset.citationKey,
              trigger,
            };
            showExcerpt(ref);
          } else await openSource(ref.file, ref.line, ref.column);
        } catch (e) {
          if (current === project) notice(e.message);
        }
      });
    if (b.kind === 'media') return asset(b);
    if (b.kind === 'remote') {
      const box = el('figure', 'chat-attachment shared-link'),
        cap = el('figcaption');
      const u = new URL(b.href);
      const link = el('a', '', b.caption || b.name || 'Open attachment');
      link.href = u.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      cap.append(link, el('span', '', u.hostname));
      if (['image', 'video', 'audio'].includes(b.mediaKind)) {
        const preview = button(
          'View ' + b.mediaKind,
          () => {
            const node = el(b.mediaKind === 'image' ? 'img' : b.mediaKind);
            node.referrerPolicy = 'no-referrer';
            node.crossOrigin = 'anonymous';
            if (b.mediaKind === 'image') node.alt = b.caption || b.name;
            else node.controls = true;
            node.onerror = () => {
              node.replaceWith(
                el('p', 'chat-file-help', 'Open the attachment link to view it on ' + u.hostname + '.'),
              );
            };
            node.src = b.href;
            preview.replaceWith(node);
          },
          'quiet',
        );
        box.append(preview);
      }
      box.append(cap);
      return box;
    }
    if (b.kind === 'notice') return el('p', 'chat-notice', b.text);
    const resolved = b.kind === 'permission' && b.phase !== 'waiting';
    const panel = el(
      resolved ? 'details' : 'section',
      resolved ? 'chat-decision resolved' : 'chat-decision',
    );
    if (b.kind === 'permission') {
      const heading = el(
        'h4',
        '',
        b.phase === 'waiting'
          ? 'Your permission is needed'
          : b.phase === 'allowed'
            ? 'Permission granted'
            : b.phase === 'declined'
              ? 'Permission declined'
              : b.phase === 'expired'
                ? 'Permission expired'
                : b.phase === 'unrecorded'
                  ? 'Permission could not be saved'
                  : 'Permission closed',
      );
      if (resolved) {
        const summary = el('summary');
        summary.append(
          glyph(b.phase === 'allowed' ? 'check' : 'close'),
          el('span', 'decision-state', heading.textContent),
          el('span', 'decision-title', b.title),
          glyph('chevron'),
        );
        panel.append(summary);
      } else panel.append(el('p', 'action-name', heading.textContent), el('h4', '', b.title));
      if (b.explanation) {
        panel.append(el('p', '', b.explanation.what), el('p', '', b.explanation.why));
        const effect = el('div', 'action-effects');
        effect.append(el('h5', '', 'What could change'), el('p', '', b.explanation.effect));
        if (b.effects?.length && !/only returns information/i.test(b.effects[0]))
          effect.append(el('p', 'action-fact', b.effects[0]));
        const verified = el('details', 'chat-verified'),
          summary = el('summary', '', 'TraceCode’s review');
        verified.append(summary);
        for (const v of (b.effects ?? []).slice(1)) verified.append(el('p', 'action-fact', v));
        for (const item of b.evidence ?? []) {
          const chain = [...(item.via ?? []), item.source].map(
            (s) => s.file + (s.script ? ' (' + s.script + ')' : s.line ? ' · ' + s.line : ''),
          );
          verified.append(el('p', 'action-fact', chain.join(' → ') + ' — ' + item.description));
        }
        for (const limit of b.boundaries ?? []) verified.append(el('p', 'action-fact', limit));
        effect.append(
          el('p', 'action-scope', b.scope),
          ...(b.effects?.length > 1 || b.evidence?.length || b.boundaries?.length ? [verified] : []),
        );
        panel.append(effect);
      }
      if (b.phase === 'waiting' && !live?.elsewhere) {
        const actions = el('div', 'chat-decisions');
        actions.append(
          button('Allow once', () => decide(turn, b, true), 'primary'),
          button('Decline', () => decide(turn, b, false), 'quiet'),
        );
        panel.append(actions);
      }
    } else if (b.kind === 'question') {
      panel.append(el('h4', '', b.text));
      if (b.phase === 'waiting' && !live?.elsewhere) {
        const form = el('form', 'chat-question'),
          field = el('input');
        field.setAttribute('aria-label', 'Your answer');
        field.maxLength = 2000;
        const send = el('button', 'quiet', 'Reply');
        send.type = 'submit';
        form.onsubmit = (e) => {
          e.preventDefault();
          if (field.value.trim()) void decide(turn, b, field.value);
        };
        for (const opt of b.options ?? [])
          form.append(button(opt, () => decide(turn, b, opt), 'quiet'));
        form.append(field, send);
        panel.append(form);
      } else if (b.answer) panel.append(el('p', '', b.answer));
    }
    return panel;
  }
  async function decide(turn, b, value) {
    const p = project,
      where = nodes.get(turn.id)?.blocks.get(b.id)?.el;
    for (const c of where?.querySelectorAll('button,input') ?? []) c.disabled = true;
    try {
      await call('chatDecision', { project: p, turn: turn.id, action: b.id, value });
      await refresh();
    } catch (e) {
      if (p === project) {
        notice(e.message);
        for (const c of where?.querySelectorAll('button,input') ?? []) c.disabled = false;
      }
    }
  }
  function turnNode(r) {
    const wrapper = el('article', 'chat-turn'),
      user = el('section', 'chat-user'),
      who = el('div', 'chat-byline');
    who.append(el('strong', '', 'You'), el('time', '', time(r.at)));
    user.append(who, el('p', 'chat-user-text', r.task));
    if (r.reference) user.append(asset(r.reference));
    const reply = el('section', 'chat-assistant'),
      by = el('div', 'chat-byline');
    const character = assistantCharacter(r.provider);
    by.append(character);
    reply.append(by);
    const body = el('div', 'chat-blocks'),
      draft = el('p', 'chat-live-text'),
      foot = el('div', 'chat-turn-foot');
    reply.append(body, draft, foot);
    wrapper.append(user, reply);
    return { wrapper, body, draft, foot, character, blocks: new Map(), galleries: new Map() };
  }
  function draw(r) {
    let row = nodes.get(r.id);
    if (!row) {
      row = turnNode(r);
      nodes.set(r.id, row);
      log.append(row.wrapper);
    }
    row.character.dataset.phase = r.phase;
    let gallery;
    for (const [i, b] of r.blocks.entries()) {
      const k = b.id ?? i,
        sig = JSON.stringify(b),
        old = row.blocks.get(k);
      const media = b.kind === 'media' || b.kind === 'remote';
      if (media && !gallery) {
        gallery = row.galleries.get(k);
        if (!gallery) {
          gallery = el('div', 'chat-gallery');
          gallery.setAttribute('role', 'group');
          gallery.setAttribute('aria-label', 'Shared attachments');
          row.galleries.set(k, gallery);
          row.body.append(gallery);
        }
      }
      if (old?.sig !== sig) {
        const node = block(b, r);
        if (old) old.el.replaceWith(node);
        else if (media) gallery.append(node);
        else if (b.kind === 'text' && gallery) row.body.insertBefore(node, gallery);
        else row.body.append(node);
        row.blocks.set(k, { el: node, sig });
      }
      if (!media) gallery = null;
    }
    const phase = {
      waiting: r.blocks.some(
        (b) => ['permission', 'question'].includes(b.kind) && b.phase === 'waiting',
      )
        ? ''
        : 'Waiting for you',
      stopped: 'Stopped',
      failed: 'Couldn’t finish',
    };
    row.foot.replaceChildren();
    if (phase[r.phase]) row.foot.append(el('span', 'chat-phase', phase[r.phase]));
    if (r.notice) row.foot.append(el('span', '', r.notice));
    if (['failed', 'stopped'].includes(r.phase))
      row.foot.append(
        button(
          'Edit message',
          () => {
            const field = $('#task');
            if (
              field.value.trim() &&
              field.value !== r.task &&
              !window.confirm('Replace the current draft with this message?')
            )
              return;
            field.value = r.task;
            field.dispatchEvent(new Event('input'));
            field.focus();
          },
          'text-act',
        ),
      );
    if (r.version?.count > 0) {
      if (['failed', 'stopped'].includes(r.phase)) {
        const n = r.version.count;
        row.foot.append(
          el(
            'span',
            '',
            n + (n === 1 ? ' changed file' : ' changed files') + ' recorded before the reply ended.',
          ),
        );
      }
      const link = button(
        'Review changes',
        () => review(r.version.id, true),
        'text-act chat-review-link',
      );
      link.prepend(glyph('compare'));
      row.foot.append(link);
    } else if (r.version && r.phase === 'complete')
      row.foot.append(el('span', '', 'No project changes recorded.'));
    if (r.versionNotice) row.foot.append(el('span', '', r.versionNotice));
    if (['failed', 'stopped'].includes(r.phase) && r.observedChecks?.length) {
      const details = el('details', 'version-checks');
      details.append(el('summary', '', 'Local execution observations'));
      for (const text of r.observedChecks) details.append(el('p', '', text));
      row.foot.append(details);
    }
    if (!['waiting', 'working'].includes(r.phase)) row.draft.textContent = '';
  }
  function update() {
    const activeProvider = provider || state().provider || 'codex';
    const name = providerName(activeProvider);
    const help = $('#chat-active-window');
    help.hidden = !live || (!live.elsewhere && live.provider === provider);
    help.textContent = live?.elsewhere
      ? 'A reply is in progress in another TraceCode window. Continue there to answer or stop it.'
      : live
        ? 'A reply is in progress with ' +
          providerName(live.provider) +
          '. Select that assistant to continue.'
        : '';
    $('#chat-empty').hidden = !!records.size;
    const providerNameplate = $('#chat-provider-name');
    if (providerNameplate.dataset.provider !== activeProvider) {
      providerNameplate.dataset.provider = activeProvider;
      $('#chat-provider').title = 'Choose assistant · ' + name;
      providerNameplate.replaceChildren(
        assistantCharacter(activeProvider, true),
        el('span', 'chat-provider-title', name),
      );
    }
    $('#chat-empty-hint').textContent =
      'Ask ' + name + ' a question or describe a change to this project.';
    $('#task').placeholder = 'Message ' + name + '…';
    $('#chat-key').hidden = !!live || busy;
    $('#chat-stop').hidden = !live || busy || live.elsewhere || live.provider !== provider;
    $('#chat-stop').disabled = busy;
    changed();
  }
  function schedule(ms) {
    clearTimeout(timer);
    if (project) timer = setTimeout(() => void refresh(), ms);
  }
  async function refresh() {
    if (!project || checking) return;
    if (document.hidden) {
      schedule(1100);
      return;
    }
    const current = generation;
    checking = true;
    try {
      const known = Object.fromEntries([...records].map(([id, r]) => [id, r.rev]));
      const data = await call('chatState', { project, provider, known });
      if (current !== generation) return;
      const near = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 85;
      for (const id of records.keys())
        if (!data.order.includes(id)) {
          records.delete(id);
          nodes.get(id)?.wrapper.remove();
          nodes.delete(id);
        }
      const was = live;
      live = data.live;
      for (const r of data.turns) {
        records.set(r.id, r);
        draw(r);
      }
      const active = live?.provider === provider ? records.get(live.id) : null;
      const lastBlock = active?.blocks.at(-1);
      const quiet =
        active?.phase === 'working' &&
        live.phase === 'working' &&
        !live.elsewhere &&
        !live.draft?.trim() &&
        !active.notice &&
        !active.versionNotice &&
        (!lastBlock ||
          (['permission', 'question'].includes(lastBlock.kind) && lastBlock.phase !== 'waiting'));
      waiting(quiet ? nodes.get(active.id) : null, active?.provider);
      if (live && live.provider === provider && nodes.has(live.id)) {
        const n = nodes.get(live.id);
        n.draft.textContent = live.draft || '';
        if (live.phase === 'waiting' && was?.phase !== 'waiting')
          $('#chat-announcement').textContent = 'Your assistant needs a decision.';
      }
      if (was && !live) {
        const turn = records.get(was.id),
          last = turn?.blocks.filter((b) => b.kind === 'text').at(-1);
        $('#chat-announcement').textContent =
          turn?.phase === 'complete'
            ? providerName(was.provider) +
              ' replied. ' +
              (last?.text.slice(0, 300) ?? 'Shared attachments are in the conversation.')
            : turn?.notice || 'The reply ended.';
      }
      if (near && (data.turns.length || liveStamp !== live?.rev))
        scroll.scrollTop = scroll.scrollHeight;
      liveStamp = live?.rev;
      update();
    } catch (e) {
      if (current === generation) {
        waiting(null);
        notice(e.message);
      }
    } finally {
      if (current === generation) {
        checking = false;
        schedule(live ? 420 : 3500);
      }
    }
  }
  function use(p, id) {
    if (p === project && id === provider) return;
    retry = null;
    generation++;
    clearTimeout(timer);
    project = p;
    provider = id;
    waiting(null);
    records.clear();
    nodes.clear();
    log.replaceChildren();
    live = null;
    busy = false;
    checking = false;
    liveStamp = '';
    pinned = true;
    update();
    if (p) void refresh();
  }
  async function send(a) {
    if (busy || live) throw Error('Wait for the current reply or stop it first.');
    const old = generation;
    busy = true;
    update();
    try {
      const fingerprint = JSON.stringify([a.project, a.provider, a.task, a.revision, a.settings]);
      if (!retry || retry.fingerprint !== fingerprint) retry = { fingerprint, id: crypto.randomUUID() };
      const r = await call('chatSend', { ...a, requestId: retry.id });
      retry = null;
      if (old !== generation) return false;
      live = { id: r.id, provider, phase: 'working' };
      schedule(0);
      return true;
    } finally {
      if (old === generation) {
        busy = false;
        update();
      }
    }
  }
  $('#chat-stop').onclick = async () => {
    if (!live || busy) return;
    busy = true;
    update();
    const seq = generation;
    try {
      await call('chatStop', { project, turn: live.id });
    } catch (e) {
      notice(e.message);
    } finally {
      if (seq === generation) {
        busy = false;
        await refresh();
        update();
      }
    }
  };
  $('#chat-close-source').onclick = () => $('#chat-source-dialog').close();
  $('#chat-source-dialog').onclose = () => {
    if ($('#chat-source-dialog').open) return;
    $('#chat-source-content').replaceChildren();
    const back = sourceReturn;
    sourceReturn = null;
    if (
      !back ||
      back.project !== project ||
      back.provider !== provider ||
      $('#coding').hidden ||
      document.querySelector('dialog[open]')
    )
      return;
    const focus = back.trigger.isConnected
      ? back.trigger
      : [...(nodes.get(back.turn)?.wrapper.querySelectorAll('.chat-citation') ?? [])].find(
          (b) => b.dataset.citationKey === back.key,
        );
    focus?.focus({ preventScroll: true });
  };
  $('#chat-close-media').onclick = () => $('#chat-media-dialog').close();
  $('#chat-media-dialog').onclose = () => $('#chat-media-content').replaceChildren();
  return { use, send, refresh, busy: () => busy || !!live };
}
