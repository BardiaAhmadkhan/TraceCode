// Detection runs on local text. Only positions and rule IDs leave the scanner.
const keyFormat =
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,200}|sk-(?:proj-|svcacct-|ant-[A-Za-z0-9]+-)?[A-Za-z0-9_-]{24,256}|xox[baprs]-[A-Za-z0-9-]{18,200}|npm_[A-Za-z0-9]{30,120}|sb_secret_[A-Za-z0-9_-]{20,150}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g;
const named =
  /(?:^|[^A-Za-z0-9_$])["']?([A-Za-z0-9_.$-]{0,80}(?:api[_-]?key|access[_-]?(?:key|token)|auth[_-]?token|secret(?:[_-]?(?:key|token|access[_-]?key))?|password|passwd|private[_-]?key))["']?\s*(?::\s*(?:string|str)\s*)?[:=]\s*(["'\x60])([^\r\n"'\x60]{8,512})\2/gi;
const plain =
  /(?:^|\n)[ \t-]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_-]{0,96})[ \t]*[:=][ \t]*([A-Za-z0-9+/._~=-]{12,512})(?=[ \t\r\n,#}]|$)/g;
const keyName =
  /(?:api[_-]?key|access[_-]?(?:key|token)|auth[_-]?token|secret(?:[_-]?(?:key|token|access[_-]?key))?|password|passwd|private[_-]?key)$/i;
const passwordUri =
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis(?:s)?|amqps?):\/\/[^/\s:@"']{0,128}:([^/\s@"']{4,256})@/gi;
function example(value) {
  return /^(?:<[^>]*>|\$\{.*\}|\{\{.*\}\}|(?:process\.env|os\.environ|env\.|secrets\.|vault:|env:|settings\.)[\s\S]*|(?:your|replace|changeme|dummy|example|sample|placeholder|test-only|fake)(?:$|[-_ ].*)|x{5,}|\*{4,}|█+)$/i.test(
    value,
  );
}
function likely(name, value) {
  if (
    example(value) ||
    /^(?:pk_(?:live|test)_|sb_publishable_)[A-Za-z0-9_-]+$/.test(value) ||
    !value.trim() ||
    /^(?:public[_-]?key|publishable[_-]?key)$/i.test(name) ||
    /[{}\s$<>]/.test(value)
  )
    return false;
  if (/^(?:https?:\/\/|file:|\/|\.\/)/i.test(value)) return false;
  const counts = new Map();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    entropy -= p * Math.log2(p);
  }
  return (
    value.length >= 12 &&
    counts.size >= 7 &&
    entropy >= 2.9 &&
    (/[0-9]/.test(value) || (/[A-Z]/.test(value) && /[a-z]/.test(value)) || /[^A-Za-z0-9]/.test(value))
  );
}
export function credentialPatterns(text) {
  if (
    !/(?:PRIVATE KEY|gh[pousr]_|github_pat_|[sr]k_|sk-|xox[baprs]-|npm_|AIza|key|token|secret|passw|passwd|:\/\/)/i.test(
      text,
    )
  )
    return [];
  const found = [];
  const begin = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/g;
  let key;
  while ((key = begin.exec(text))) {
    const stop = '-----END ' + key[1] + '-----',
      at = text.indexOf(stop, begin.lastIndex);
    const end = at < 0 ? text.length : at + stop.length;
    found.push({ start: key.index, end, rule: 'private-key' });
    begin.lastIndex = end;
  }
  for (const m of text.matchAll(keyFormat))
    found.push({
      start: m.index,
      end: m.index + m[0].length,
      rule: m[0].startsWith('AIza') ? 'key-restrictions' : 'service-key',
    });
  for (const [regex, group] of [
    [named, 3],
    [plain, 2],
    [passwordUri, 1],
  ])
    for (const m of text.matchAll(regex)) {
      const value = m[group],
        uri = regex === passwordUri;
      if (uri ? example(value) : !keyName.test(m[1]) || !likely(m[1], value)) continue;
      const end = m.index + m[0].length - (uri || regex === named ? 1 : 0);
      const strong =
        !uri &&
        value.length >= 24 &&
        new Set(value).size >= 13 &&
        /[a-z]/.test(value) &&
        /[A-Z]/.test(value) &&
        /[0-9]/.test(value) &&
        !/(?:public|publishable|client[_-]?id)/i.test(m[1]);
      found.push({
        start: end - value.length,
        end,
        rule: uri ? 'connection-password' : 'assigned-secret',
        ...(strong && { strong: true }),
      });
    }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const spans = [];
  for (const span of found) {
    const prior = spans.at(-1);
    if (prior && span.start < prior.end) {
      prior.end = Math.max(prior.end, span.end);
      continue;
    }
    spans.push(span);
  }
  return spans;
}
