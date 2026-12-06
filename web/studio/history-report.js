import { el, button, glyph } from '/dom.js';
import { renderProse } from './assistant-prose.js';

// Old reports can contain the path to the assistant's disposable checkout.
// Only a path confirmed in this saved comparison becomes an action.
function candidatePath({ file, link }) {
  if (file) return file;
  if (!link) return null;
  let path;
  try {
    path = decodeURIComponent(link[2].replace(/^<|>$/g, '')).replaceAll('\\', '/');
  } catch {
    return null;
  }
  const session =
    /^(?:[a-z]:\/|\/)(?:[^/]+\/)*tracecode-sessions-[a-z0-9-]+\/[a-f0-9-]{36}\/client\/(.+)$/i.exec(
      path,
    );
  path = (session?.[1] ?? path).replace(/(?::|#L)\d+(?::\d+)?$/, '').replace(/^\.\//, '');
  return path &&
    path.length <= 1800 &&
    !/[\\:?#\u0000-\u001f]/.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
    ? path
    : null;
}
export function historyReport(report, openFile) {
  const section = el('section', 'version-report'),
    title = el(
      'h4',
      '',
      report.summary || report.checks?.length ? 'Assistant’s report' : 'Execution record',
    );
  section.append(title);
  const references = new Map();
  const resolve = (part) => {
    const file = candidatePath(part);
    if (!file) return;
    const label = part.label ?? part.link?.[1] ?? file;
    const mark = el('span', 'report-reference', label);
    const marks = references.get(file) ?? [];
    marks.push(mark);
    references.set(file, marks);
    return mark;
  };
  const content = renderProse(report.summary, resolve, 'report-prose');
  const blocks = [...content.children];
  const longSingle = blocks.length === 1 && content.textContent.length > 560;
  if (blocks.length > 2 || (blocks.length > 1 && content.textContent.length > 430) || longSingle) {
    const more = el('details', 'report-more'),
      toggle = el('summary', '', 'Read full report'),
      rest = el('div', 'report-prose');
    if (longSingle) {
      const preview = el(
        'p',
        'report-preview',
        content.textContent.slice(0, 245).replace(/\s+\S*$/, '') + '…',
      );
      section.append(preview);
      rest.append(...blocks);
      more.ontoggle = () => {
        preview.hidden = more.open;
      };
    } else {
      rest.append(...blocks.slice(1));
      section.append(content);
    }
    more.addEventListener('toggle', () => {
      toggle.textContent = more.open ? 'Show less' : 'Read full report';
    });
    more.append(toggle, rest);
    section.append(more);
  } else section.append(content);
  if (report.checks?.length) {
    const checks = el('details', 'version-checks report-checks'),
      list = el('ul');
    checks.append(el('summary', '', 'Checks reported by the assistant'));
    for (const check of report.checks) {
      const row = el('li');
      row.append(renderProse(check, resolve, 'report-prose'));
      list.append(row);
    }
    checks.append(list);
    section.append(checks);
  }
  if (report.observedChecks?.length) {
    const details = el('details', 'version-checks report-checks'),
      list = el('ul');
    details.append(el('summary', '', 'Local execution observations'));
    for (const text of report.observedChecks) list.append(el('li', 'report-prose', text));
    details.append(list);
    section.append(details);
  }
  return {
    section,
    files: [...references.keys()],
    enable(matches) {
      for (const { file, offset } of matches) {
        for (const mark of references.get(file) ?? []) {
          const jump = button(mark.textContent, () => openFile(file, offset), 'report-file-link');
          jump.title = 'See saved changes to ' + file;
          mark.replaceWith(jump);
        }
        references.delete(file);
      }
    },
  };
}

export function changeDistribution(kinds) {
  const counts = Object.entries(kinds).filter(([, count]) => count > 0);
  const group = el('div', 'change-distribution'),
    bar = el('div', 'change-strip'),
    key = el('div', 'change-key');
  bar.setAttribute('aria-hidden', 'true');
  for (const [kind, count] of counts) {
    const segment = el('i'),
      legend = el('span');
    segment.dataset.kind = legend.dataset.kind = kind;
    segment.style.flexGrow = String(count);
    bar.append(segment);
    legend.append(el('i'), count + ' ' + kind.toLowerCase());
    key.append(legend);
  }
  if (counts.length > 1) group.append(bar);
  group.append(key);
  return group;
}

export function changedFileRow(entry, attribution, open) {
  const row = button('', open, 'version-file');
  row.dataset.file = entry.file;
  row.setAttribute('aria-expanded', 'false');
  const path = el('span', 'version-path'),
    name = entry.file.split('/').at(-1),
    directory = entry.file.slice(0, -name.length);
  if (directory) path.append(el('span', 'version-directory', directory));
  path.append(el('strong', '', name));
  const kind = el('span', 'file-delta', entry.kind);
  kind.dataset.kind = entry.kind;
  const note = el('small', 'file-attribution', attribution ?? '');
  row.title = entry.file;
  row.setAttribute('aria-label', [entry.file, entry.kind, attribution].filter(Boolean).join(' · '));
  row.append(glyph('file'), path, note, kind, glyph('next'));
  return row;
}
