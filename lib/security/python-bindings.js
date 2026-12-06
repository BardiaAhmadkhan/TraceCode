import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
const known = ['random', 'time', 'uuid', 'hashlib', 'logging', 'os', 'flask', 'json'];
function locations(file, name) {
  const folder = path.posix.dirname(file);
  return [...new Set(['', 'src', ...(folder === '.' ? [] : [folder])])].flatMap((dir) =>
    [name + '.py', name + '/__init__.py'].map((p) => (dir ? dir + '/' + p : p)),
  );
}
export function inventoryBindings(file, index) {
  if (!/\.pyw?$/i.test(file)) return [];
  return known.filter((name) => locations(file, name).some((p) => index.has(p)));
}
// Only look at metadata for the few explicitly referenced library names. A
// slow or inaccessible filesystem leaves the binding uncertain.
export async function workingBindings(root, file, text) {
  if (!root || !rootedFile(file)) return [];
  const names = known.filter((name) => new RegExp('\\b' + name + '\\b').test(text));
  if (!names.length) return [];
  async function exists(relative) {
    const absolute = path.join(root, relative),
      dir = path.dirname(absolute);
    try {
      if (path.relative(dir, await realpath(dir)) !== '') return true;
      const st = await lstat(absolute);
      return st.isSymbolicLink() || st.isFile();
    } catch (e) {
      return !['ENOENT', 'ENOTDIR'].includes(e.code);
    }
  }
  const result = Promise.all(
    names.map(async (name) =>
      (await Promise.all(locations(file, name).map(exists))).some(Boolean) ? name : null,
    ),
  ).then((rows) => rows.filter(Boolean));
  let timer;
  try {
    return await Promise.race([
      result,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(names), 200);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function rootedFile(file) {
  return (
    typeof file === 'string' &&
    !path.isAbsolute(file) &&
    !file.split(/[\\/]/).some((p) => p === '..' || p === '.' || !p) &&
    !/[:\\]/.test(file)
  );
}
export function resolveBindings(row, names) {
  return row.bindingModules?.some((name) => names.includes(name))
    ? { ...row, confidence: 'review', reason: 'binding' }
    : row;
}
