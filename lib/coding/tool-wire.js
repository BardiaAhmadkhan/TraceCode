// Only the versioned managed client uses this presentation. The bridge's value API stays structured.
export function toolWire(tool, value) {
  if (tool === 'read_file' && typeof value.text === 'string') {
    const { text, ...location } = value;
    return JSON.stringify(location) + '\n' + text;
  }
  if (tool === 'project_context' && Array.isArray(value.sources)) {
    if (!value.sources.length) return JSON.stringify(value);
    const meta = {
      ...(value.outline && { outline: value.outline }),
      ...(value.questionCount && { questionCount: value.questionCount, unresolved: value.unresolved }),
      ...(value.unresolvedPaths && { unresolvedPaths: value.unresolvedPaths }),
      ...(value.importCoverage && { importCoverage: value.importCoverage }),
    };
    const header = Object.keys(meta).length ? JSON.stringify(meta) + '\n' : '';
    return (
      header +
      value.sources
        .map((s) => {
          const { text, ...location } = s;
          return JSON.stringify(location) + (text === undefined ? '' : '\n' + text);
        })
        .join('\n\n')
    );
  }
  if (tool === 'search_project' && Array.isArray(value.matches)) {
    const { coverage, ...full } = value;
    const original = JSON.stringify(full);
    const columns = [
      'file',
      'line',
      'column',
      'endLine',
      'endColumn',
      'excerptColumn',
      'text',
      'endsLine',
      'match',
      'contextFrom',
    ];
    if (value.matches.some((m) => Object.keys(m).some((k) => !columns.includes(k)))) return original;
    const files = Object.keys(value.revisions),
      indexes = new Map(files.map((f, i) => [f, i]));
    const packed = JSON.stringify({
      files: files.map((f) => [f, value.revisions[f]]),
      columns: ['fileIndex', ...columns.slice(1)],
      matches: value.matches.map((m) => {
        const row = columns.map((k) => (k === 'file' ? indexes.get(m.file) : (m[k] ?? null)));
        while (row.length && row.at(-1) === null) row.pop();
        return row;
      }),
      nextOffset: value.nextOffset,
    });
    return packed.length < original.length ? packed : original;
  }
  return JSON.stringify(value);
}
