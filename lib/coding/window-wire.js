// Take the union of verified, complete intervals from this reply alone. Keep the
// original request order and every per-window coordinate in the window table.
export function packSourceWindows(sources, original) {
  if (!Array.isArray(sources) || sources.length < 2 || sources.length > 4) return original;
  const byRevision = new Map(),
    windows = [],
    blocks = [];
  for (const [index, source] of sources.entries()) {
    const { file, base, totalLines, text, first, last, ...rest } = source;
    if (
      typeof text !== 'string' ||
      !base ||
      !Number.isSafeInteger(totalLines) ||
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(last) ||
      first < 1 ||
      last < first ||
      last > totalLines ||
      (rest.column ?? 1) !== 1 ||
      (rest.next?.column ?? 1) !== 1 ||
      rest.textFrom !== undefined ||
      rest.priorLines ||
      rest.alreadyShown
    )
      return original;
    const lines = text.split('\n');
    if (lines.length !== last - first + 1) return original;
    const key = JSON.stringify([file, base, totalLines]);
    if (!byRevision.has(key)) byRevision.set(key, []);
    byRevision.get(key).push({ index, file, base, totalLines, first, last, lines });
    windows.push({ first, last, ...rest });
  }
  let repeated = 0;
  for (const group of byRevision.values()) {
    let block;
    for (const range of group.sort((a, b) => a.first - b.first || a.index - b.index)) {
      if (!block || range.first > block.first + block.lines.length - 1) {
        block = {
          file: range.file,
          base: range.base,
          totalLines: range.totalLines,
          first: range.first,
          lines: [],
          indices: [],
        };
        blocks.push(block);
      }
      block.indices.push(range.index);
      const start = range.first - block.first;
      for (const [i, line] of range.lines.entries()) {
        if (start + i === block.lines.length) block.lines.push(line);
        else {
          if (block.lines[start + i] !== line) return original;
          repeated += line.replace(/\s+|(.)\1{3,}/gu, '').length;
        }
      }
    }
  }
  if (repeated < 96) return original;
  blocks.sort((a, b) => Math.min(...a.indices) - Math.min(...b.indices));
  const section = blocks.map(({ indices, lines, ...location }, i) => {
    const block = i + 1;
    for (const index of indices) windows[index].block = block;
    return (
      JSON.stringify({ block, ...location, last: location.first + lines.length - 1 }) +
      '\n' +
      lines.join('\n')
    );
  });
  const packed = [JSON.stringify({ windows }), ...section].join('\n\n');
  return packed.length + Math.max(160, original.length * 0.12) <= original.length ? packed : original;
}
