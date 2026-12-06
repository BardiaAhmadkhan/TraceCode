import { ProposalPrivacy } from '../security/proposal-privacy.js';
import { maskedText } from '../security/credentials.js';
import { projectPrivacy, assertPublicPath } from '../security/private-paths.js';
import { sourceLineBreaks } from '../sources.js';
import { describeModule } from './module-context.js';

import { referencesEarlierChange, resumesInterruptedChange } from './request-language.js';
const common = new Set(
  'a an the in to on it is of as at be and then that with same keep also this previous first should would does fix make use change now other has from which when without while earlier corresponding again project function method please both for the their these still instead allow restore'.split(
    ' ',
  ),
);
const terms = (text) =>
  new Set(
    (
      text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase()
        .match(/[a-z0-9]+/g) ?? []
    ).filter((t) => t.length >= 2 && !common.has(t)),
  );
function relatedDeclaration(file, rows, line, task, earlier) {
  const symbols = describeModule(file, rows);
  const previous = symbols.filter((s) => s.line <= line).at(-1);
  if (!previous || line - previous.line > 70) return null;
  const old = terms(earlier),
    wanted = terms(task.split(/\b(?:keep|preserv(?:e|ing)|without changing|should still)\b/i)[0]),
    family = terms(previous.name);
  const candidates = [];
  for (const symbol of symbols) {
    if (symbol.line === previous.line || Math.abs(symbol.line - line) > 400) continue;
    const tokens = terms(symbol.name);
    const shared = [...tokens].filter((w) => family.has(w)).length;
    if (!shared) continue;
    const fresh = [...tokens].filter((w) => wanted.has(w) && !family.has(w) && !old.has(w));
    if (!fresh.length) continue;
    candidates.push({
      line: symbol.line,
      score: fresh.length * 6 + shared * 2 + 1 / (1 + Math.abs(symbol.line - line) / 32),
    });
  }
  candidates.sort((a, b) => b.score - a.score || a.line - b.line);
  return candidates.length && (!candidates[1] || candidates[0].score - candidates[1].score >= 1)
    ? candidates[0].line
    : null;
}
// Historical attribution nominates locations only. Current scope, current file bytes
// and the privacy observer independently authorize everything shown to the assistant.
export async function followupEvidence(workspace, versions, prior, packet, task) {
  if (
    !prior ||
    !versions ||
    !workspace.navigate ||
    !(referencesEarlierChange(task) || (prior.interrupted && resumesInterruptedChange(task)))
  )
    return '';
  const origin = workspace.project.snapshot.origin,
    policy = projectPrivacy(origin).revision;
  const report = await versions.work('reasonSites', {
    left: prior.base,
    right: prior.outcome,
    request: prior.id,
  });
  const choices = [],
    seen = new Set(),
    observer = new ProposalPrivacy();
  for (const s of report?.sites ?? []) {
    if (choices.length >= 2 || seen.size >= 4) break;
    if (
      s.attribution !== 'confirmed' ||
      !s.after ||
      s.after.last - s.after.first > 60 ||
      seen.has(s.file)
    )
      continue;
    seen.add(s.file);
    let source;
    try {
      await workspace.navigate({ windows: [{ file: s.file, line: s.after.first, lines: 1 }] });
      assertPublicPath(origin, s.file);
      source = workspace.workingText(s.file, 256 * 1024);
    } catch {
      workspace.signal.throwIfAborted();
      continue;
    }
    if (
      source.hash !== s.after.hash ||
      maskedText(source.text) !== source.text ||
      observer.observe(source.text, source.hash) !== source.text ||
      observer.limited
    )
      continue;
    const rows = source.text.split(sourceLineBreaks(s.file));
    const next = relatedDeclaration(s.file, rows, s.after.first, task, prior.task);
    const add = (line, kind) => {
      if (choices.length >= 2) return;
      const first = Math.max(1, line - 2),
        last = Math.min(rows.length, line + 4);
      if (
        (packet.inlineRanges ?? []).some(
          (r) => r.file === s.file && r.hash === source.hash && r.first <= first && r.last >= last,
        )
      )
        return;
      choices.push({ file: s.file, line, first, last, source, kind });
    };
    if (next) add(next, 'Related declaration matching this request');
    add(
      s.after.first,
      prior.interrupted
        ? 'Confirmed edit saved before the previous reply stopped'
        : 'Confirmed edit from the last request',
    );
  }
  if (!choices.length || workspace.privacy.limited || projectPrivacy(origin).revision !== policy)
    return '';
  const out = [];
  for (const c of choices) {
    if (
      workspace.privacy.conceal(maskedText(c.file)) !== c.file ||
      workspace.privacy.conceal(c.source.text) !== c.source.text
    )
      continue;
    try {
      if (workspace.workingText(c.file, 256 * 1024).hash !== c.source.hash) continue;
    } catch {
      continue;
    }
    const r = workspace.reads.read(c.file, c.source, {
      line: c.first,
      lines: c.last - c.first + 1,
      byteBudget: 560,
    });
    if (!r.text) continue;
    out.push(
      c.kind +
        ' at ' +
        c.file +
        ':' +
        c.line +
        ' (revision ' +
        r.hash +
        ')\n' +
        r.text
          .split('\n')
          .map((v, i) => String(i + r.first) + ' ' + v)
          .join('\n'),
    );
  }
  return out.join('\n');
}
