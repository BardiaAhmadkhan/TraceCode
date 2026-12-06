import { sourcePrivacySpans } from './source-privacy.js';
export const maskUnit = '█';
// Primary findings carry a rule and source coordinates. The display projection
// additionally protects repeats, terminal metadata and explicitly private blocks.
export function credentialSpans(text) {
  return sourcePrivacySpans(text, false);
}
export function maskedText(text, spans = sourcePrivacySpans(text), forSearch = false) {
  if (!spans.length) return text;
  const unit = forSearch ? '\0' : maskUnit;
  const pieces = [];
  let at = 0;
  for (const { start, end } of spans) {
    pieces.push(
      text.slice(at, start),
      text.slice(start, end).replace(/[^\r\n\u2028\u2029]+/g, (s) => unit.repeat(s.length)),
    );
    at = end;
  }
  pieces.push(text.slice(at));
  return pieces.join('');
}
export function located(text, spans) {
  const rows = [];
  let line = 1,
    start = 0;
  const endings = text.matchAll(/\r\n|[\r\n\u2028\u2029]/g);
  let br = endings.next();
  for (const span of spans) {
    while (!br.done && br.value.index < span.start) {
      start = br.value.index + br.value[0].length;
      line++;
      br = endings.next();
    }
    rows.push({
      rule: span.rule,
      line,
      column: span.start - start + 1,
      ...(span.strong && { strong: true }),
    });
  }
  return rows;
}
// A duplicate in another setting counts as a new exposure even when its value already exists.
export function introducedCredentials(before, after) {
  const spans = credentialSpans(after);
  if (!spans.length) return [];
  const inventory = new Map();
  const identity = (text, s) =>
    s.rule === 'private-key'
      ? text.slice(s.start, s.end).replace(/[\r\n\u2028\u2029]/g, '')
      : text.slice(s.start, s.end);
  for (const s of credentialSpans(before)) {
    const v = JSON.stringify([s.rule, !!s.strong, identity(before, s)]);
    inventory.set(v, (inventory.get(v) ?? 0) + 1);
  }
  let originalLines, proposedLines;
  function counts(text) {
    const rows = new Map();
    for (const line of text.split(/\r\n|[\r\n\u2028\u2029]/))
      if (line.trim()) rows.set(line, (rows.get(line) ?? 0) + 1);
    return rows;
  }
  const added = spans.filter((s) => {
    const v = identity(after, s);
    const identityKey = JSON.stringify([s.rule, !!s.strong, v]);
    const n = inventory.get(identityKey) ?? 0;
    if (n) {
      inventory.set(identityKey, n - 1);
      return false;
    }
    if (s.rule === 'declared-private' && before) {
      originalLines ??= counts(before);
      proposedLines ??= counts(after);
      // Annotating data that already exists improves the boundary. A newly
      // added copy of the same line still needs an independent review.
      if (
        [...counts(v).keys()].every((l) => (proposedLines.get(l) ?? 0) <= (originalLines.get(l) ?? 0))
      )
        return false;
    }
    return true;
  });
  return located(after, added);
}

export function wouldSaveMask(before, after, concealedBefore) {
  const mark = maskUnit.repeat(4);
  if (!after.includes(mark) || !(sourcePrivacySpans(before).length || concealedBefore?.()))
    return false;
  const rows = (s) => s.split(/\r\n|[\r\n\u2028\u2029]/).filter((line) => line.includes(mark));
  const old = new Map();
  for (const line of rows(before)) old.set(line, (old.get(line) ?? 0) + 1);
  return rows(after).some((line) => {
    const n = old.get(line) ?? 0;
    if (n) old.set(line, n - 1);
    return !n;
  });
}
