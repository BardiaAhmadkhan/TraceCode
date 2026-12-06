import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { assertPublicPath } from '../security/private-paths.js';
import { projectPath } from './project-path.js';

// Distinguish known absence from an inaccessible or policy-protected path.
// Do not inspect other directory entries to answer an existence predicate.
export function projectPathType(root, file, overlay, ignored) {
  if (file === '') return 'directory';
  projectPath(file);
  assertPublicPath(root, file);
  const parts = file.split('/');
  let current = root,
    rel = '',
    missing = false,
    stat;
  for (let i = 0; i < parts.length; i++) {
    rel = rel ? rel + '/' + parts[i] : parts[i];
    if (ignored?.has(rel)) throw Error('This path is outside the captured project scope.');
    current = path.join(current, parts[i]);
    if (missing) continue;
    stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      missing = true;
      continue;
    }
    if (
      stat.isSymbolicLink() ||
      path.relative(current, realpathSync.native(current)) !== '' ||
      (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))
    )
      throw Error('Choose a regular path inside the project.');
    if (i < parts.length - 1 && !stat.isDirectory()) return 'missing';
  }
  assertPublicPath(root, file);
  if (overlay?.has(file)) return 'file';
  if (!missing) return stat.isDirectory() ? 'directory' : 'file';
  if (overlay) for (const name of overlay.keys()) if (name.startsWith(file + '/')) return 'directory';
  return 'missing';
}
