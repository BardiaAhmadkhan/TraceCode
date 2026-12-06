import { privacyFields, matcher, addLiteralMatches, controlEnd } from './private-fields.js';

const control = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const breaks = /[\r\n\u2028\u2029]/;
const limit = 2 * 1024 * 1024;
const opaque = (n) => [{ start: 0, end: n, rule: 'privacy-limit' }];

// Compute positions in visible text before finding fields split by terminal markup.
// The caller masks the original UTF-16 units; source columns and mixed line endings survive.
function projection(text, display) {
  if (!control.test(text)) return { plain: text.replace(/\r(?!\n)|[\u2028\u2029]/g, '\n'), hidden: [] };
  const at = new Uint32Array(text.length),
    parts = [],
    hidden = [];
  let length = 0,
    from = 0;
  function copy(start, end) {
    if (end === start) return;
    parts.push(text.slice(start, end).replace(/\r(?!\n)|[\u2028\u2029]/g, '\n'));
    for (let i = start; i < end; i++) at[length++] = i;
  }
  for (let i = 0; i < text.length; i++) {
    if (!control.test(text[i])) continue;
    copy(from, i);
    const end = controlEnd(text, i) + 1;
    if (display && !/^\x1b\[[0-9;:?]*[ -/]*[@-~]$/.test(text.slice(i, end)))
      hidden.push({ start: i, end, rule: 'source-control' });
    if (hidden.length > 4096) return null;
    for (let j = i; j < end; j++)
      if (breaks.test(text[j])) {
        parts.push('\n');
        at[length++] = j;
      }
    from = end;
    i = end - 1;
  }
  copy(from, text.length);
  return { plain: parts.join(''), at, hidden };
}

export function sourcePrivacySpans(text, display = true, observe) {
  if (!text.length) return [];
  if (text.length > limit || (text.length > limit / 4 && Buffer.byteLength(text) > limit))
    return opaque(text.length);
  const view = projection(text, display);
  if (!view) return opaque(text.length);
  const values = new Set();
  let chars = 0,
    overflow = false;
  const remember = (value, rule) => {
    observe?.(value, rule);
    if (!display || !value || value.length < 4 || /^█+$/.test(value) || values.has(value) || overflow)
      return;
    if (values.size >= 96 || chars + value.length > 24576) {
      overflow = true;
      return;
    }
    values.add(value);
    chars += value.length;
  };
  const fields = privacyFields(view.plain, remember, true);
  if (!fields || overflow) return opaque(text.length);
  if (values.size && !addLiteralMatches(fields, view.plain, matcher(values)))
    return opaque(text.length);
  if (view.at)
    for (const r of fields) {
      r.end = view.at[r.end - 1] + 1;
      r.start = view.at[r.start];
    }
  fields.push(...view.hidden);
  if (fields.length < 2) return fields;
  fields.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const r of fields) {
    const prev = merged.at(-1);
    if (prev && prev.end > r.start) prev.end = Math.max(prev.end, r.end);
    else merged.push(r);
  }
  return merged;
}
