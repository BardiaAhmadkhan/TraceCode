// Only the sandbox's verified, bounded reply can identify the active FastAPI endpoints.
// Each link is checked against the file actually captured by this run.
export function apiCatalog(response, snapshot) {
  if (response?.status !== 200 || response.body.length > 512 * 1024) return null;
  let value;
  try {
    value = JSON.parse(response.body);
  } catch {
    return null;
  }
  if (value?.adapter !== 'tracecode-fastapi/1' || !Array.isArray(value.routes)) return null;
  const rows = [],
    methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']);
  for (const r of value.routes.slice(0, 400)) {
    if (
      typeof r?.path !== 'string' ||
      !r.path.startsWith('/') ||
      r.path.length > 512 ||
      !Array.isArray(r.methods)
    )
      continue;
    const verbs = [...new Set(r.methods.filter((m) => methods.has(m)))].sort();
    if (!verbs.length) continue;
    const loc = r.source,
      meta = loc && snapshot.files.get(loc.file);
    rows.push({
      path: r.path,
      methods: verbs,
      name: typeof r.name === 'string' ? r.name.slice(0, 160) : '',
      ...(meta &&
        meta.hash === loc.hash &&
        Number.isSafeInteger(loc.line) &&
        loc.line > 0 && { source: { file: loc.file, line: loc.line, hash: meta.hash } }),
    });
  }
  return rows.length
    ? { routes: rows, limited: value.limited === true || value.routes.length > 400 }
    : null;
}
