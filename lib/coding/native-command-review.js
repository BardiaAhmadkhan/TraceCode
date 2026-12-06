import path from 'node:path';
import { commandEffects } from './command-effects.js';
import { readText } from './files.js';
import { projectPath } from './project-path.js';
import { projectPathType } from './terminal-location.js';

function reviewFolder(cwd, roots) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.split(/[\\/]/).includes('..'))
    return null;
  for (const root of roots) {
    if (!root) continue;
    const relative = path.relative(root, cwd);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      continue;
    const dir = relative.split(path.sep).join('/');
    try {
      if (projectPathType(root, dir) === 'directory') return { root, dir };
    } catch {}
  }
  return null;
}
// Native approval does not transfer authority to TraceCode. Its inspection is
// observational and must correspond to the client's reported working directory.
export function nativeCommandReview(
  request,
  { projectRoot, clientRoot, privacy, platform = process.platform },
) {
  const folder = reviewFolder(request.cwd, [clientRoot, projectRoot]);
  const reported = String(request.shell ?? '')
    .split(/[\\/]/)
    .at(-1)
    .replace(/\.exe$/i, '')
    .toLowerCase();
  const tool = String(request.tool ?? '').toLowerCase();
  const dialect = ['sh', 'bash', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh'].includes(reported)
    ? reported
    : /(?:^|[./_])bash(?:$|[./_])/.test(tool)
      ? 'bash'
      : /^(?:powershell|pwsh|cmd)(?:\.exe)?$/.test(tool)
        ? tool.replace(/\.exe$/, '')
        : null;
  const shells = dialect ? [dialect] : platform === 'win32' ? ['powershell', 'cmd'] : ['sh'];
  const seen = new Map();
  let bytes = 0;
  function readSource(file) {
    if (!folder || typeof file !== 'string') return null;
    if (seen.has(file)) return seen.get(file);
    if (seen.size >= 12 || bytes >= 131072) return null;
    let text = null;
    try {
      const source = readText(folder.root, projectPath(file), {
        singleLink: true,
        maxBytes: Math.min(32768, 131072 - bytes),
      });
      text = source.text;
      bytes += source.size;
    } catch {}
    seen.set(file, text);
    return text;
  }
  const assess = (shell) =>
    commandEffects(
      shell === 'cmd'
        ? ['cmd', '/d', '/c', request.command]
        : [shell, ['powershell', 'pwsh'].includes(shell) ? '-Command' : '-c', request.command],
      {
        native: true,
        nativePlatform: platform,
        cwd: folder?.dir ?? null,
        readSource: folder ? readSource : undefined,
        privacy,
      },
    );
  const main = assess(shells[0]);
  if (shells.length > 1) {
    const other = assess(shells[1]);
    const differences = [...other.hazards, ...(other.conditionalHazards ?? [])].filter(
      (h) => !main.hazards.includes(h),
    );
    if (differences.length) {
      main.conditionalHazards = [...new Set([...(main.conditionalHazards ?? []), ...differences])];
      for (const e of other.effects)
        if (!main.effects.includes(e) && main.effects.length < 10)
          main.effects.push('Under Command Prompt, ' + e[0].toLowerCase() + e.slice(1));
    }
    for (const item of other.evidence) {
      if (main.evidence.length >= 12) break;
      if (
        !main.evidence.some(
          (e) =>
            e.kind === item.kind &&
            e.source.file === item.source.file &&
            e.source.line === item.source.line &&
            e.source.script === item.source.script,
        )
      )
        main.evidence.push({
          ...item,
          description:
            'Under Command Prompt, ' + item.description[0].toLowerCase() + item.description.slice(1),
        });
    }
    main.boundaries = main.boundaries.slice(0, 3);
    main.boundaries.push(
      'The client did not report a shell. Windows PowerShell and Command Prompt can interpret this request differently.',
    );
  }
  if (folder && main.evidence?.length)
    main.scope += ' The cited source was read from the reported folder during review.';
  return privacy ? privacy.project(main) : main;
}
