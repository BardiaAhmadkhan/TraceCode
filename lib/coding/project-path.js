import { allowedName } from '../studio/snapshot.js';
export function projectPath(file) {
  if (
    typeof file !== 'string' ||
    !file ||
    file.length > 1800 ||
    file
      .split('/')
      .some(
        (s) =>
          !s ||
          s === '.' ||
          s === '..' ||
          /[. ]$|[<>|?"*]/.test(s) ||
          !allowedName(s) ||
          !allowedName(s.toLowerCase()) ||
          /^(?:\.claude|\.cursor|\.agents|\.gitconfig|\.local|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(
            s,
          ),
      )
  )
    throw Error('Choose a regular file inside the project folder.');
  return file;
}

export function localSource(cwd, operand) {
  if (typeof operand !== 'string' || !operand || operand.startsWith('-')) return null;
  const name = operand.replace(/^\.\//, '');
  try {
    return projectPath(cwd ? cwd + '/' + name : name);
  } catch {
    return null;
  }
}
