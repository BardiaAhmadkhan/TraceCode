import { api, button, el, glyph, traceLink } from './dom.js';

const watchers = new WeakMap();

export async function refreshVisibleLinks(panel) {
  const mounted = panel.querySelector('.link-details');
  if (mounted) await watchers.get(mounted)?.();
}

function directionList(traceId, spanId, direction) {
  const group = el('div', 'link-group'),
    label = direction === 'outgoing' ? 'Links from this span' : 'Spans linking here';
  const heading = el('h4');
  const results = el('div');
  let revision = 0,
    currentOffset = 0,
    lastPage = '';
  group.append(heading, results);
  async function load(offset = currentOffset, moveFocus = false) {
    const current = ++revision;
    results.setAttribute('aria-busy', 'true');
    try {
      const page = await api('get_span_links', { traceId, spanId, direction, offset, limit: 5 });
      if (current !== revision) return;
      const total = page.summary[direction];
      if (offset && offset >= total)
        return load(Math.max(0, Math.floor((total - 1) / 5) * 5), moveFocus);
      currentOffset = offset;
      const stamp = JSON.stringify([offset, page.links, page.nextOffset]);
      if (lastPage === stamp) return;
      lastPage = stamp;
      const focused = results.contains(document.activeElement) ? document.activeElement : null;
      const list = el('ul', 'linked-spans');
      for (const target of page.links) {
        const item = el('li');
        if (target.availability === 'retained') {
          const link = traceLink(target.traceId, target.name);
          link.href += '&span=' + target.spanId;
          link.dataset.linkedSpan = target.spanId;
          item.append(
            link,
            el(
              'small',
              '',
              target.service + ' · ' + target.traceId.slice(0, 8) + ' / ' + target.spanId,
            ),
          );
        } else {
          item.append(
            el(
              'strong',
              '',
              target.availability === 'span-missing'
                ? 'Span missing from retained trace'
                : 'Trace outside this archive',
            ),
            el('code', '', target.traceId + ' / ' + target.spanId),
          );
          if (target.availability === 'span-missing')
            item.append(traceLink(target.traceId, 'Open retained trace'));
        }
        list.append(item);
      }
      const controls = el('div', 'link-pages');
      if (offset)
        controls.append(
          button('Previous links', () => load(Math.max(0, offset - 5), true), 'evidence-link'),
        );
      if (page.nextOffset !== null)
        controls.append(button('Next links', () => load(page.nextOffset, true), 'evidence-link'));
      results.replaceChildren(list, controls);
      if (!page.links.length) results.prepend(el('p', '', 'No links on this page.'));
      if (moveFocus || focused) {
        heading.tabIndex = -1;
        const restored =
          focused?.hash && [...list.querySelectorAll('a')].find((a) => a.hash === focused.hash);
        (restored || heading).focus({ preventScroll: !moveFocus });
      }
    } catch (error) {
      if (current !== revision) return;
      lastPage = '';
      results.replaceChildren(
        el('p', '', 'Links unavailable. ' + error.message),
        button('Retry links', () => load(offset, true), 'evidence-link'),
      );
    } finally {
      if (current === revision) results.removeAttribute('aria-busy');
    }
  }
  return {
    group,
    load,
    setCount(count) {
      heading.textContent = label + ' (' + count + ')';
    },
  };
}

export function linkedSpans(traceId, spanId, summary) {
  const details = el('details', 'span-details link-details');
  const title = el('summary'),
    text = el('span');
  title.append(text, glyph('chevron'));
  details.append(title);
  const lists = new Map(),
    note = el('p', 'link-note');
  details.append(note);
  function display(s) {
    const total = s.outgoing + s.incoming;
    details.hidden = !total && !s.loss;
    text.textContent = 'Span links (' + total + ')';
    for (const direction of ['outgoing', 'incoming']) {
      const entry = lists.get(direction);
      if (!s[direction]) {
        entry?.group.remove();
        lists.delete(direction);
        continue;
      }
      if (!entry) {
        const added = directionList(traceId, spanId, direction);
        lists.set(direction, added);
        details.insertBefore(
          added.group,
          direction === 'outgoing' ? (lists.get('incoming')?.group ?? note) : note,
        );
      }
      lists.get(direction).setCount(s[direction]);
    }
    note.hidden = !s.loss;
    if (s.loss) {
      const { upstream, invalid, capped } = s.loss;
      note.textContent = [
        upstream && upstream + ' dropped by the exporter',
        invalid && invalid + ' invalid at capture',
        capped && capped + ' over the capture limit',
      ]
        .filter(Boolean)
        .join(' · ');
    }
  }
  display(summary);
  const refreshOpen = () =>
    details.open ? Promise.all([...lists.values()].map((entry) => entry.load())) : undefined;
  watchers.set(details, async () => {
    const report = await api('get_span_links', { traceId, spanId, limit: 1 });
    if (!details.isConnected) return;
    display(report.summary);
    await refreshOpen();
  });
  details.addEventListener('toggle', () => {
    void refreshOpen();
  });
  return details;
}
