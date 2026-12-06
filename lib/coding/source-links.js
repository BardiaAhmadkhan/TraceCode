// The chat renderer and evidence recorder recognize the same source references.
export function inlineParts(text) {
  return text.split(
    /(\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60|!?\[[^\]\n]{1,180}\]\((?:<[^>\n]+>|[^)\n]+)\)|(?<![\p{L}\p{M}\p{N}_@./\\-])[\p{L}\p{M}\p{N}_@./\\-]+(?::\d+|#L\d+)(?::\d+)?)/gu,
  );
}
export function sourceToken(part) {
  const link = part.match(/^!?\[([^\]\n]+)\]\((<[^>\n]+>|[^)\n]+)\)$/);
  let body = (link?.[2] ?? part).replace(/^(?:\x60|\*\*)|(?:\x60|\*\*)$/g, '');
  if (body.startsWith('<') && body.endsWith('>')) body = body.slice(1, -1);
  if (link) {
    try {
      body = decodeURIComponent(body);
    } catch {
      return { link };
    }
  }
  const m = body.match(/^(.+?)(?::|#L)(\d+)(?::(\d+))?$/u);
  if (!m) return { link };
  const file = m[1].replaceAll('\\', '/').replace(/^\.\//, ''),
    line = Number(m[2]),
    column = m[3] ? Number(m[3]) : null;
  if (
    file.length > 1800 ||
    file.split('/').some((s) => !s || s === '.' || s === '..' || s.includes(':')) ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    (column !== null && (!Number.isSafeInteger(column) || column < 1))
  )
    return { link };
  return { link, file, line, column, label: link?.[1] ?? body };
}

export function mentionedSources(text) {
  const refs = [],
    seen = new Set();
  let code = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\x60\x60\x60/.test(line)) {
      code = !code;
      continue;
    }
    if (code) continue;
    for (const part of inlineParts(line)) {
      const ref = sourceToken(part);
      if (!ref.file) continue;
      const key = JSON.stringify([ref.file, ref.line, ref.column]);
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push(ref);
      if (refs.length === 24) return refs;
    }
  }
  return refs;
}
