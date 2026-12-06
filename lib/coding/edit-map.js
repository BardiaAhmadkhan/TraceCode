function lineCount(text) {
  if (!text.length) return 0;
  let count = text.endsWith('\n') ? 0 : 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++;
  return count;
}

export function editMap(before, after, patch, visibleRows) {
  if (visibleRows.length < 2) return null;
  const sections = [];
  for (const [index, limit] of visibleRows.entries()) {
    const hunk = patch.hunks[index];
    let oldLine = hunk.oldStart,
      newLine = hunk.newStart,
      shown = 0;
    const section = { index, before: null, after: null };
    for (const line of hunk.lines) {
      const sign = line[0];
      if (sign === '\\') continue;
      if (shown++ >= limit) break;
      if (sign === '-' || sign === '+') {
        const key = sign === '-' ? 'before' : 'after',
          at = sign === '-' ? oldLine : newLine;
        const band = (section[key] ??= { first: at, last: at, count: 0, runs: [] });
        const run = band.runs.at(-1);
        if (run && run[1] === at - 1) run[1] = at;
        else band.runs.push([at, at]);
        band.last = at;
        band.count++;
      }
      if (sign !== '+') oldLine++;
      if (sign !== '-') newLine++;
    }
    if (section.before || section.after) sections.push(section);
  }
  if (sections.length < 2) return null;
  return { before: lineCount(before), after: lineCount(after), total: patch.hunks.length, sections };
}
