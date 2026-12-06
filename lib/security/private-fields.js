import { tableFields } from './tabular-privacy.js';
import { credentialPatterns } from './credential-patterns.js';
export const terminalControl =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const maxText = 2 * 1024 * 1024;

export function controlEnd(input, i) {
  const code = input.charCodeAt(i);
  let kind = code;
  if (code === 27 && i + 1 < input.length) {
    const next = input.charCodeAt(i + 1);
    if (next >= 64 && next <= 95) {
      kind = next + 64;
      i++;
    } else if (next >= 32 && next <= 47) {
      while (i + 1 < input.length && input.charCodeAt(i + 1) >= 32 && input.charCodeAt(i + 1) <= 47)
        i++;
      if (i + 1 < input.length) i++;
    } else if (next >= 48 && next <= 126) i++;
  }
  if (kind === 155) {
    while (i + 1 < input.length) {
      const n = input.charCodeAt(++i);
      if (n >= 64 && n <= 126) break;
    }
  } else if ([144, 152, 157, 158, 159].includes(kind)) {
    while (i + 1 < input.length) {
      const n = input.charCodeAt(++i);
      if (n === 156 || (kind === 157 && n === 7)) break;
      if (n === 27 && input[i + 1] === '\\') {
        i++;
        break;
      }
    }
  }
  return i;
}

// Work on a whole bounded stream. Escape strings can contain private metadata,
// and color sequences can divide the visible characters of a single field.
export function terminalPlain(input, source = false) {
  if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(input))
    return input.includes('\r')
      ? input.replace(/\r\n|\r/g, (m) => (m.length === 2 || !source ? '\n' : ' '))
      : input;
  const pieces = [];
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 10 || code === 9 || !terminalControl.test(input[i])) continue;
    pieces.push(input.slice(start, i));
    if (code === 13) {
      const paired = input[i + 1] === '\n';
      if (paired) i++;
      pieces.push(paired || !source ? '\n' : ' ');
    } else {
      const at = i;
      i = controlEnd(input, i);
      if (source && i > at) {
        const lines = input.slice(at, i + 1).match(/\n/g);
        if (lines) pieces.push('\n'.repeat(lines.length));
      }
    }
    start = i + 1;
  }
  pieces.push(input.slice(start));
  return pieces.join('');
}

function referenceOnly(v) {
  return /^(?:(?:Bearer|Basic|Token)\s*)?(?:\$\{[^}]+\}|\{\{[^}]+\}\}|<[^>]+>|\$[A-Za-z_]\w*)?$/i.test(
    v,
  );
}

export function declaredRanges(text, remember) {
  if (!text.includes('@tracecode-private')) return [];
  const ranges = [];
  // Restrict directives to standalone source comments. Text describing the directive is ordinary text.
  const mark =
    /^[ \t]*(?:\/\/|#|--|\/\*+|\*|<!--)[ \t]*@tracecode-private(?:-(begin|end))?[ \t]*(?:\*\/|-->)?[ \t]*(?=\r?$)/gm;
  let block = null;
  function add(start, end) {
    if (end <= start) return;
    ranges.push({ start, end, rule: 'declared-private' });
    for (const m of text.slice(start, end).matchAll(/[:=][ \t]*(["'\x60])([^"'\x60\r\n]{4,512})\1/g))
      remember(m[2], 'declared-private');
    for (const line of text.slice(start, end).split(/\r?\n/)) {
      const value = line.trim();
      if (value.length >= 4 && value.length <= 512 && !/[=:]/.test(value) && /[a-z0-9]/i.test(value))
        remember(value, 'declared-private');
    }
  }
  for (const m of text.matchAll(mark)) {
    let start = m.index + m[0].length;
    if (text[start] === '\r') start++;
    if (text[start] === '\n') start++;
    if (m[1] === 'end') {
      if (block !== null) {
        add(block, m.index);
        block = null;
      }
      continue;
    }
    if (block !== null) continue;
    if (m[1] === 'begin') {
      block = start;
      continue;
    }
    while (start < text.length) {
      const nl = text.indexOf('\n', start),
        end = nl < 0 ? text.length : nl;
      if (text.slice(start, end).trim()) {
        add(start, end);
        break;
      }
      start = end + 1;
    }
    if (ranges.length > 4096) return null;
  }
  if (block !== null) add(block, text.length);
  return ranges;
}

// Classification words alone are common in code. Require a structured record ID,
// a confidentiality designation and a business record type in the literal itself.
function classifiedRecords(text) {
  if (!/internal|confidential|restricted|nonpublic|private/i.test(text)) return [];
  const found = [];
  const literal = /(["'\x60])([A-Za-z0-9][\w.-]{5,175})\1/g;
  for (const m of text.matchAll(literal)) {
    const value = m[2],
      parts = value
        .replace(/([a-z])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .split(/[._-]+/);
    if (
      !parts.some((p) => /^(?:internal|confidential|restricted|nonpublic|private)$/.test(p)) ||
      !parts.some((p) =>
        /^(?:bid|tender|quote|payroll|salary|forecast|acquisition|valuation|settlement)$/.test(p),
      ) ||
      !parts.some((p) => /^\d{2,}$|^(?=[a-z0-9]{5,}$)(?=.*\d)(?=.*[a-z])[a-z0-9]+$/.test(p)) ||
      parts.some((p) => /^(?:sample|fixture|example|template|demo|placeholder|mock|test)$/.test(p))
    )
      continue;
    const end = m.index + m[0].length - 1;
    found.push({ start: end - value.length, end, rule: 'classified-record' });
    if (found.length > 4096) return null;
  }
  return found;
}

export function privacyFields(text, remember, source = false) {
  const declared = declaredRanges(text, remember);
  if (!declared) return null;
  const records = classifiedRecords(text);
  if (!records) return null;
  const ranges = credentialPatterns(text);
  ranges.push(...records);
  ranges.push(...declared);
  const table = tableFields(text, remember);
  if (!table) return null;
  ranges.push(...table);
  if (ranges.length > 4096) return null;
  for (const r of ranges)
    if (r.rule !== 'declared-private')
      remember(
        text.slice(r.start, r.end),
        r.rule === 'assigned-secret' && !r.strong ? 'advisory' : r.rule,
      );
  if (
    !/(?:authorization|cookie|x-api-key|x-auth-token|[?&]|:\/\/|--(?:password|passwd|token|access-token|auth-token|api-key|client-secret|oauth2-bearer))/i.test(
      text,
    )
  )
    return ranges;
  let examined = 0;
  function add(start, end, learn = true) {
    if (end <= start) return;
    ranges.push({ start, end, rule: 'request-credential' });
    if (learn) remember(text.slice(start, end), 'request-credential');
  }
  function header(name, raw) {
    const value = raw.trim();
    if (/authorization$/i.test(name)) {
      const token = /^(?:Bearer|Basic|Token)\s+([^\s,'";]+)/i.exec(value);
      if (token) remember(token[1], 'request-credential');
      else remember(value, 'request-credential');
    } else if (/cookie$/i.test(name)) {
      const pairs = value.split(';');
      for (const p of /^set-/i.test(name) ? pairs.slice(0, 1) : pairs) {
        const at = p.indexOf('=');
        if (at >= 0)
          remember(
            p
              .slice(at + 1)
              .trim()
              .replace(/^"(.*)"$/, '$1'),
            /sid|session|auth|token|credential|jwt/i.test(p.slice(0, at))
              ? 'request-credential'
              : 'cookie-setting',
          );
      }
    } else remember(value, 'request-credential');
  }
  const headers =
    /(?:^|[\s"'=({>,])((?:proxy-)?authorization|x-api-key|x-auth-token|set-cookie|cookie)[ \t]*:[ \t]*/gim;
  for (const m of text.matchAll(headers)) {
    let start = m.index + m[0].length;
    const quote = m[0][0];
    let stop = text.indexOf('\n', start);
    if (stop < 0) stop = text.length;
    if (source && ['"', "'", '`'].includes(text[start])) {
      const q = text[start++];
      let i = start;
      while (i < stop && text[i] !== q) {
        if (text[i] === '\\' && i + 1 < stop) i++;
        i++;
      }
      stop = i;
    } else if (quote === '"' || quote === "'") {
      const end = text.indexOf(quote, start);
      if (end >= 0 && end < stop) stop = end;
    } else {
      while (stop < text.length && /[ \t]/.test(text[stop + 1] ?? '')) {
        const pos = text.indexOf('\n', stop + 1);
        stop = pos < 0 ? text.length : pos;
      }
    }
    if (source) {
      const raw = text.slice(start, stop).trim();
      if (referenceOnly(raw)) continue;
      // Object-literal bindings such as {authorization: req.headers.authorization}
      // contain an expression rather than a credential literal.
      if (
        start === m.index + m[0].length &&
        /^(?:[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*|(?:process\.env|os\.environ)\[[^\]]+\])\s*(?:[,};].*|\(.*\).*)$/.test(
          raw,
        ) &&
        !/^(?:Bearer|Basic|Token|Digest)\s+/i.test(raw)
      )
        continue;
    }
    examined += stop - start;
    if (examined > maxText * 2 || stop - start > 24576 || ranges.length >= 4096) return null;
    add(start, stop, false);
    header(m[1], text.slice(start, stop));
  }
  const quoted =
    /(["'])((?:proxy-)?authorization|x-api-key|x-auth-token|set-cookie|cookie)\1[ \t]*[:,][ \t]*(["'])/gi;
  for (const m of text.matchAll(quoted)) {
    const start = m.index + m[0].length;
    let end = start;
    while (end < text.length && text[end] !== '\n' && text[end] !== m[3]) {
      if (text[end] === '\\' && end + 1 < text.length && text[end + 1] !== '\n') end++;
      end++;
    }
    examined += end - start;
    if (end - start > 24576 || examined > maxText * 2 || ranges.length >= 4096) return null;
    const raw = text.slice(start, end);
    if (source && referenceOnly(raw.trim())) continue;
    add(start, end, false);
    header(m[2], raw);
    if (m[3] === '"' && raw.includes('\\')) {
      try {
        header(m[2], JSON.parse('"' + raw + '"'));
      } catch {
        /* Keep the complete displayed value concealed. */
      }
    }
  }
  for (const m of text.matchAll(
    /[?&](?:access_token|auth_token|api[_-]?key|client_secret|password|token|sig|signature)=([^&#\s'"]+)/gi,
  )) {
    if (ranges.length >= 4096) return null;
    const end = m.index + m[0].length;
    add(end - m[1].length, end);
  }
  for (const m of text.matchAll(/\b[a-z][a-z0-9+.-]{1,18}:\/\/[^/\s:@?#'"]*:([^/\s@?#'"]+)@/gi)) {
    if (ranges.length >= 4096) return null;
    const end = m.index + m[0].length - 1;
    add(end - m[1].length, end);
  }
  for (const m of text.matchAll(
    /(?:^|\s)--(?:password|passwd|token|access-token|auth-token|api-key|client-secret|oauth2-bearer)(?:=|[ \t]+)(?:"([^"\n]+)"|'([^'\n]+)'|([^\s'";|&]+))/gi,
  )) {
    if (ranges.length >= 4096) return null;
    const v = m[1] ?? m[2] ?? m[3],
      end = m.index + m[0].length - (m[3] === undefined ? 1 : 0);
    add(end - v.length, end);
  }
  return ranges;
}

export function matcher(values) {
  const nodes = [{ next: new Map(), fail: 0, length: 0 }];
  for (const v of values) {
    let state = 0;
    for (let i = 0; i < v.length; i++) {
      const next = nodes[state].next;
      if (!next.has(v[i])) {
        next.set(v[i], nodes.length);
        nodes.push({ next: new Map(), fail: 0, length: 0 });
      }
      state = next.get(v[i]);
    }
    nodes[state].length = v.length;
  }
  const queue = [...nodes[0].next.values()];
  for (let i = 0; i < queue.length; i++) {
    const state = queue[i];
    for (const [ch, to] of nodes[state].next) {
      let f = nodes[state].fail;
      while (f && !nodes[f].next.has(ch)) f = nodes[f].fail;
      const fail = nodes[f].next.get(ch) ?? 0;
      nodes[to].fail = fail;
      nodes[to].length = Math.max(nodes[to].length, nodes[fail].length);
      queue.push(to);
    }
  }
  return nodes;
}
export function addLiteralMatches(ranges, text, nodes) {
  let state = 0;
  for (let i = 0; i < text.length; i++) {
    while (state && !nodes[state].next.has(text[i])) state = nodes[state].fail;
    state = nodes[state].next.get(text[i]) ?? 0;
    const n = nodes[state].length;
    if (n) {
      ranges.push({ start: i + 1 - n, end: i + 1 });
      if (ranges.length > 4096) return false;
    }
  }
  return true;
}
