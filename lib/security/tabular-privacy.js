const secretColumn =
  /^(?:(?:proxy)?authorization|cookie|setcookie|apikey|xapikey|xauthtoken|(?:access|refresh|session|auth|recovery|reset)token|clientsecret|password|passwd|privatekey)$/;
const contactColumn =
  /^(?:(?:customer|contact|account|employee|patient|member|user))?(?:email|emailaddress)$/;
const key = (s) => s.trim().toLowerCase().replace(/[ _-]/g, '');

function record(text, offset, separator, limit = text.length) {
  const fields = [];
  let p = offset;
  do {
    if (fields.length >= 256 || p > limit) return null;
    const quoted = text[p] === '"';
    if (quoted) p++;
    const start = p;
    while (p < limit) {
      if (quoted && text[p] === '"') {
        if (text[p + 1] !== '"') break;
        p += 2;
        continue;
      }
      if (!quoted && (text[p] === separator || text[p] === '\r' || text[p] === '\n')) break;
      p++;
    }
    const end = p;
    if (quoted) {
      if (p >= limit || text[p] !== '"') return null;
      p++;
      while (p < limit && (text[p] === ' ' || (text[p] === '\t' && separator !== '\t'))) p++;
    }
    fields.push({ start, end });
    if (p < limit && text[p] === separator) {
      p++;
      continue;
    }
    if (p >= limit && p < text.length) return null;
    if (p < text.length && text[p] !== '\n' && text[p] !== '\r') return null;
    if (text[p] === '\r') p++;
    if (text[p] === '\n') p++;
    return { fields, next: p };
  } while (true);
}

// Parse the first logical record, using the same quote and escape rules as the
// data rows. Delimiters inside another heading must not shift a private column.
export function tableFields(text, remember) {
  const preview = text.slice(0, 8192);
  if (
    !/token|authorization|cookie|password|passwd|key|secret|email/i.test(preview) ||
    !/[\r\n]/.test(preview)
  )
    return [];
  const offset = Number(text.charCodeAt(0) === 0xfeff);
  let table = null;
  for (const separator of ['\t', ',']) {
    if (!preview.includes(separator)) continue;
    const header = record(text, offset, separator, preview.length);
    if (!header || header.fields.length < 2) continue;
    const names = header.fields.map((c) => key(text.slice(c.start, c.end)));
    const rules = names.map((n) =>
      secretColumn.test(n)
        ? 'request-credential'
        : contactColumn.test(n)
          ? 'personal-data-record'
          : null,
    );
    if (!rules.some(Boolean)) continue;
    if (table) return null;
    table = { names, rules, offset: header.next, separator };
  }
  if (!table) return [];
  const ranges = [];
  for (let p = table.offset; p < text.length;) {
    if (text[p] === '\n' || text[p] === '\r') {
      p++;
      continue;
    }
    const row = record(text, p, table.separator);
    if (!row || row.fields.length !== table.rules.length) return null;
    for (const [i, field] of row.fields.entries()) {
      const { start, end } = field,
        rule = table.rules[i];
      if (!rule || end <= start) continue;
      if (end - start > 24576 || ranges.length >= 4096) return null;
      const raw = text.slice(start, end).replaceAll('""', '"').trim();
      ranges.push({ start, end, rule });
      remember(raw, rule);
      if (/authorization$/.test(table.names[i])) {
        const token = /^(?:Bearer|Basic|Token)\s+(\S+)/i.exec(raw);
        if (token) remember(token[1], 'request-credential');
      }
      if (/cookie$/.test(table.names[i]))
        for (const part of raw.split(';')) {
          const split = part.indexOf('=');
          if (split >= 0)
            remember(
              part.slice(split + 1).trim(),
              /sid|session|auth|token|credential|jwt/i.test(part.slice(0, split))
                ? 'request-credential'
                : 'cookie-setting',
            );
        }
    }
    p = row.next;
  }
  return ranges;
}
