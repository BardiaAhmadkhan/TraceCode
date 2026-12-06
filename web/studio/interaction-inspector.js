import { el, button, glyph, verification } from '/dom.js';
import { recordedTimings, operationTitle } from './evidence-navigation.js';
import { revealEvidence } from './evidence-space.js';

const icons = {
  Interface: 'preview',
  Requests: 'route',
  Backend: 'layers',
  Database: 'database',
  Other: 'trace',
};
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
export function interactionInspector({
  id,
  title,
  spans,
  history,
  names,
  groups,
  details,
  expanded,
  workbench,
  onClose,
  onReturn,
  onTrace,
  onSource,
  onInspect,
  onAttach,
  onRetry,
  onOpenFile,
  onLines,
  codeBlock,
}) {
  const top = el('div', 'inspector-top'),
    caption = el('span', 'trace-label', 'Interaction evidence');
  caption.prepend(glyph('trace'));
  const close = button('', onClose, 'inspector-close');
  close.id = 'evidence-close';
  close.setAttribute('aria-label', 'Close evidence');
  close.title = 'Close evidence';
  close.append(glyph('close'));
  if (onReturn) {
    const back = button('Back to workflow', onReturn, 'inspector-back');
    back.id = 'evidence-return';
    back.prepend(glyph('next'));
    top.append(back, close);
  } else top.append(caption, close);
  const header = el('header', 'trace-head'),
    counts = el('p', 'trace-count');
  const files = new Set(spans.map((s) => s.source?.file).filter(Boolean)),
    errors = spans.filter((s) => s.status === 'error' || s.httpStatus >= 400);
  const singleSource = spans.length === 1 && !!(spans[0].source?.file && spans[0].source.line);
  const action = /^(Click|Edit|Change|Submit)\s+(.+)$/s.exec(title);
  const headline = el('h2', '', action ? action[2] : title);
  if (action) headline.setAttribute('aria-label', title);
  if (action) {
    const caption =
      singleSource && operationTitle(spans[0]) !== spans[0].name ? operationTitle(spans[0]) : action[1];
    header.append(el('p', 'trace-action-type', caption));
  }
  counts.append(el('span', '', plural(spans.length, 'operation') + ' recorded'));
  if (files.size) counts.append(el('span', '', plural(files.size, 'source file')));
  if (errors.length)
    counts.append(el('strong', 'trace-error-count', plural(errors.length, 'reported error')));
  header.append(headline, counts);
  if (onAttach) {
    const actions = el('div', 'trace-actions');
    const attach = button('Work on this interaction', () => onAttach(), 'primary');
    attach.append(glyph('next'));
    actions.append(attach);
    header.append(actions);
  }
  const parts = [top, header];
  if (history.length > 1 || (history.length && !history.includes(id))) {
    const field = el('div', 'inspector-history'),
      label = el('label', '', 'Captured interaction'),
      select = el('select'),
      row = el('div', 'history-controls');
    select.id = 'captured-interaction';
    label.htmlFor = select.id;
    if (!history.includes(id)) select.add(new Option('Selected · ' + title, id));
    history.forEach((trace, i) => {
      const number = history.length - i,
        name = names.get(trace);
      select.add(new Option(name ? number + ' · ' + name : 'Interaction ' + number, trace));
    });
    select.value = id;
    select.onchange = () => onTrace(select.value);
    row.append(select);
    const at = history.indexOf(id);
    for (const [direction, offset] of [
      ['Previous', 1],
      ['Next', -1],
    ]) {
      const adjacent = at < 0 ? null : history[at + offset];
      const step = button(
        '',
        () => {
          if (adjacent) onTrace(adjacent);
        },
        'history-step',
      );
      step.id = 'evidence-' + direction.toLowerCase();
      step.disabled = !adjacent;
      step.setAttribute('aria-label', direction + ' interaction');
      step.title = direction + ' interaction';
      step.append(glyph('next'));
      row.append(step);
    }
    field.append(label, row);
    parts.push(field);
  }
  const body = el('div', 'inspector-body');
  const timings = recordedTimings(spans, onInspect);
  if (groups.length > 1) {
    const path = el('nav', 'inspector-systems');
    path.setAttribute('aria-label', 'Jump to a recorded system');
    const label = el('h3', '', 'Recorded systems');
    const distribution = el('div', 'system-distribution');
    distribution.setAttribute('aria-hidden', 'true');
    for (const group of groups) {
      const slice = el('i');
      slice.dataset.layer = group.name;
      slice.style.flexGrow = String(group.spans.length);
      distribution.append(slice);
    }
    path.append(label, distribution);
    for (const { name, spans } of groups) {
      const jump = button(
        '',
        () => {
          const target = document.getElementById('stage-' + name);
          target?.focus({ preventScroll: true });
          revealEvidence(target);
        },
        'system-jump',
      );
      jump.id = 'jump-' + name;
      jump.dataset.layer = name;
      jump.append(glyph(icons[name]), name, el('span', '', String(spans.length)));
      path.append(jump);
    }
    body.append(path);
  }
  for (const { name, spans, full, selected } of groups) {
    const stage = el('section', 'trace-stage'),
      heading = el('h3', 'stage-title');
    heading.id = 'stage-' + name;
    heading.tabIndex = -1;
    stage.classList.toggle('single-source', singleSource);
    heading.append(
      glyph(singleSource ? 'location' : icons[name]),
      singleSource ? 'Source location' : name,
      el('small', '', singleSource ? name : plural(spans.length, 'operation')),
    );
    const list = el('ul', 'stage-list');
    list.id = 'operations-' + name;
    list.setAttribute('aria-label', name + ' operations');
    stage.append(heading, list);
    let all = expanded.has(name);
    const limit = 6;
    const more = button(
      '',
      () => {
        all = !all;
        drawRows();
        more.focus({ preventScroll: true });
        if (!all) heading.scrollIntoView({ block: 'nearest' });
      },
      'stage-more',
    );
    more.id = 'more-' + name;
    more.setAttribute('aria-controls', list.id);
    function drawRows() {
      stage.dataset.expanded = String(all);
      stage.dataset.system = name;
      const showing = all ? spans : spans.filter((s, i) => i < limit || s.spanId === selected);
      list.replaceChildren(...showing.map((s) => operation(s, name, full, selected)));
      more.hidden = (spans.length <= showing.length && !all) || spans.length <= limit;
      more.textContent = all ? 'Show fewer operations' : 'Show all ' + spans.length + ' operations';
      more.setAttribute('aria-expanded', String(all));
    }
    drawRows();
    stage.append(more);
    body.append(stage);
  }
  if (timings) body.append(timings);
  parts.push(body);
  const foot = el('footer', 'inspector-foot');
  if (!groups.some((g) => g.name === 'Backend' || g.name === 'Database')) {
    foot.append(el('p', 'trace-coverage', 'No backend operations were recorded.'));
  }
  const archive = el('a', '', 'Full trace ↗');
  archive.href = workbench + '/#trace=' + id;
  archive.target = '_blank';
  archive.rel = 'noopener';
  foot.append(archive);
  parts.push(foot);
  return parts;

  function operation(s, name, full, selected) {
    const li = el('li'),
      line = s.source?.line,
      file = s.source?.file;
    li.dataset.operationDetail = s.spanId;
    li.tabIndex = -1;
    const label = el(
      'strong',
      'operation-label',
      operationTitle(s) + (s.httpStatus ? ' · HTTP ' + s.httpStatus : ''),
    );
    if (operationTitle(s) !== s.name) label.title = s.name;
    if (s.status === 'error' || s.httpStatus >= 400) {
      label.append(el('span', 'operation-error', 'Reported error'));
    }
    if (s.name.startsWith('Entered ') && !s.httpStatus && !label.children.length) {
      label.replaceChildren(
        el('span', 'operation-verb', 'Entered '),
        el('span', 'operation-symbol', s.name.slice(8)),
      );
    }
    if (
      !singleSource ||
      !action ||
      operationTitle(s) === s.name ||
      s.status === 'error' ||
      s.httpStatus >= 400
    )
      li.append(label);
    if (!file || !line) {
      if (s.layer === 'ui' || s.layer === 'server')
        li.append(el('span', 'operation-unlocated', 'No source location reported'));
      return li;
    }
    const open = button(
      '',
      () => onSource(name, selected === s.spanId ? null : s.spanId),
      'operation-source',
    );
    open.dataset.span = s.spanId;
    open.setAttribute('aria-expanded', String(selected === s.spanId));
    open.title = file + ':' + line;
    open.setAttribute('aria-label', file + ':' + line);
    const location = el('span', 'operation-path');
    const split = file.lastIndexOf('/') + 1;
    if (split) location.append(el('small', '', file.slice(0, split)));
    location.append(el('strong', '', file.slice(split)));
    open.append(
      glyph('file'),
      location,
      el('small', 'operation-line', 'Line ' + line),
      glyph('chevron'),
    );
    li.dataset.located = 'true';
    li.dataset.selected = String(selected === s.spanId);
    li.append(open);
    if (s.spanId !== selected) return li;
    const excerpt = details.get(s.spanId),
      source = el('div', 'operation-excerpt');
    if (excerpt?.lines?.length) {
      const radius = singleSource ? 0 : 1;
      const block = codeBlock({
        first: excerpt.first,
        lines: excerpt.lines,
        marks: excerpt.marks,
        line,
      });
      block.id = 'code-' + s.spanId;
      block.dataset.fitSource = full ? 'full' : 'auto';
      block.dataset.radius = String(radius);
      if (!full)
        for (let i = 0; i < block.children.length; i++)
          block.children[i].hidden = Math.abs(excerpt.first + i - line) > radius;
      source.append(block);
    }
    const proof = el('div', 'operation-proof');
    const text = excerpt
      ? (verification[excerpt.state] ?? excerpt.state)
      : 'Source excerpt unavailable';
    if (text) {
      const verified = excerpt?.state === 'runtime-hash' || excerpt?.state === 'map-content';
      const state = el(
        'small',
        'source-attestation',
        excerpt?.state === 'runtime-hash' ? 'Matches recorded source' : text,
      );
      state.title = text;
      if (verified) {
        state.prepend(glyph('check'));
        state.dataset.verified = 'true';
      }
      proof.append(state);
    }
    if (excerpt?.lines?.length > (singleSource ? 1 : 3)) {
      const surrounding = button(
        full ? 'Fewer lines' : 'More lines',
        () => onLines(name, s.spanId, !full),
        'excerpt-more',
      );
      surrounding.setAttribute('aria-expanded', String(full));
      surrounding.setAttribute('aria-controls', 'code-' + s.spanId);
      surrounding.id = 'context-' + s.spanId;
      surrounding.dataset.sourceFor = s.spanId;
      proof.append(surrounding);
    }
    if (!excerpt) proof.append(button('Retry excerpt', onRetry, 'text-act'));
    source.append(proof);
    const tools = el('div', 'excerpt-tools');
    const visit = button(
      'Open source file',
      () =>
        onOpenFile(
          file,
          excerpt?.lines?.length ? line : 1,
          excerpt?.lines?.length ? s.source.column : undefined,
        ),
      'excerpt-visit',
    );
    visit.id = 'visit-' + s.spanId;
    visit.setAttribute('aria-description', file + ' · line ' + line);
    visit.prepend(glyph('file'));
    if (excerpt?.inProject) tools.append(visit);
    if (onAttach && (!singleSource || full || !excerpt?.lines?.length || excerpt.lines.length <= 1))
      tools.append(button('Work on this operation', () => onAttach(s), 'operation-attach'));
    if (tools.childElementCount) source.append(tools);
    li.append(source);
    return li;
  }
}
