import path from 'node:path';

const paths = path.posix;
export const isDirectoryIndex = (file) => /(?:^|\/)index\.html?$/i.test(file);

function preference(file) {
  const name = paths.basename(file);
  if (name === 'index.html') return 0;
  if (name === 'index.htm') return 1;
  return name.toLowerCase() === 'index.html' ? 2 : 3;
}

// Keep exact path spelling for case-sensitive hosts. Selection must be independent
// of snapshot iteration order, including a directory containing both index formats.
export function directoryIndexes(names) {
  const indexes = new Map();
  for (const file of names) {
    if (!isDirectoryIndex(file)) continue;
    const dir = paths.dirname(file);
    const previous = indexes.get(dir);
    if (
      !previous ||
      preference(file) < preference(previous) ||
      (preference(file) === preference(previous) && file < previous)
    )
      indexes.set(dir, file);
  }
  return indexes;
}

// The discovery graph and the HTTP gateway must agree about the document a link
// reaches. A trailing slash requests a directory, even if a sibling .html exists.
export function staticRoute(files, indexes, dir, relative) {
  const file = paths.join(dir, relative).replace(/\/$/, '') || '.';
  const index = indexes.get(file);
  const directory = !relative || relative.endsWith('/');
  if (!directory && files.has(file)) return { file };
  if (index) return { file: index, redirect: !directory };
  if (!directory && !paths.extname(relative)) {
    for (const extension of ['.html', '.htm'])
      if (files.has(file + extension)) return { file: file + extension };
  }
  return null;
}
