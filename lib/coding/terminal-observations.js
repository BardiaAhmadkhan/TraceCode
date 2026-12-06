// Compile a single literal native read into the existing protected operations.
// These routines never launch a shell or translate a general command for execution.
function literalWords(text) {
  if (typeof text !== 'string' || !text.trim() || /[\r\n\0]/.test(text)) return null;
  const words = [],
    pattern = /(?:'((?:[^']|'')*)'|"([^"$\x60^%!\r\n]*)"|([A-Za-z0-9_./\\:@+-]+))(?=\s|$)/y;
  let at = 0;
  while (at < text.length) {
    while (at < text.length && /[ \t]/.test(text[at])) at++;
    if (at === text.length) break;
    pattern.lastIndex = at;
    const m = pattern.exec(text);
    if (!m || words.length >= 16) return null;
    words.push(m[1] !== undefined ? m[1].replaceAll("''", "'") : (m[2] ?? m[3]));
    at = pattern.lastIndex;
  }
  return words;
}
function relative(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    /^(?:[A-Za-z]:|[\\/~-])/.test(value) ||
    /[\x00-\x1f*?[\]$%!\x60^&|<>]/.test(value)
  )
    return null;
  const normalized = value.replaceAll('\\', '/');
  return normalized.split('/').includes('..') ? null : normalized;
}

export function nativeRead(argv) {
  let [program, ...args] = argv,
    cmd = false;
  program = program.toLowerCase().replace(/^(powershell|pwsh|cmd)\.exe$/, '$1');
  if (['powershell', 'pwsh'].includes(program)) {
    while (['-noprofile', '-noninteractive', '-nologo'].includes(args[0]?.toLowerCase()))
      args = args.slice(1);
    if (args.length !== 2 || args[0]?.toLowerCase() !== '-command') return null;
    const words = literalWords(args[1]);
    if (!words?.length) return null;
    [program, ...args] = words;
    program = program.toLowerCase();
  } else if (program === 'cmd') {
    if (args[0]?.toLowerCase() !== '/d' || args[1]?.toLowerCase() !== '/c') return null;
    args = args.slice(2);
    if (args.length === 1) {
      // cmd does not use single quotes for grouping or single-quote escaping.
      if (args[0].includes("'") || /[%!^&|<>]/.test(args[0])) return null;
      args = literalWords(args[0]);
      if (!args?.length) return null;
    }
    [program, ...args] = args;
    program = program?.toLowerCase();
    cmd = true;
  }
  if (cmd) {
    if (program === 'type' && args.length === 1) {
      const f = relative(args[0]);
      return f ? ['cat', f] : null;
    }
    if (program === 'dir' && args[0]?.toLowerCase() === '/b' && args.length <= 2) {
      const dir = args.length === 2 ? relative(args[1]) : '.';
      return dir ? ['ls', '-1', dir] : null;
    }
    return null;
  }
  if (program === 'get-location' && !args.length) return ['pwd'];
  if (!['get-content', 'get-childitem'].includes(program)) return null;
  const list = program === 'get-childitem';
  let file,
    style = false,
    slice;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].toLowerCase();
    if (flag === (list ? '-name' : '-raw') && !style) {
      style = true;
      continue;
    }
    if (!list && !slice && ['-totalcount', '-head', '-tail'].includes(flag)) {
      const count = args[++i];
      if (!/^(?:[1-9]\d?|1\d\d|200)$/.test(count ?? '')) return null;
      slice = [flag === '-tail' ? 'tail' : 'head', '-n', count];
      continue;
    }
    if (flag === '-literalpath' && file === undefined) {
      file = relative(args[++i]);
      if (!file) return null;
      continue;
    }
    return null;
  }
  if (list) return style ? ['ls', '-1', file ?? '.'] : null;
  if (!file || (style && slice)) return null;
  return [...(slice ?? ['cat']), file];
}

export function packageFields(args) {
  if (args[0] !== 'pkg' || args[1] !== 'get' || args.length < 3 || args.length > 10) return null;
  const keys = args.slice(2);
  if (
    !keys.every((k) =>
      /^(?:name|version|type|private|packageManager|engines\.(?:node|npm|pnpm|yarn)|scripts\.[a-zA-Z0-9:_-]+|(?:devDependencies|dependencies|peerDependencies)\.(?:@[a-z0-9_.-]+\/)?[a-z0-9_-]+)$/.test(
        k,
      ),
    )
  )
    return null;
  return keys;
}
export function inspectPackageFields(source, keys) {
  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch {
    throw Error('The captured package.json is not valid JSON.');
  }
  const fields = Object.create(null);
  for (const key of keys) {
    let value = manifest;
    for (const part of key.split('.')) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) {
        value = undefined;
        break;
      }
      value = value[part];
    }
    if (['string', 'number', 'boolean'].includes(typeof value)) fields[key] = value;
  }
  return JSON.stringify(
    keys.length === 1 && Object.hasOwn(fields, keys[0]) ? fields[keys[0]] : fields,
    null,
    2,
  );
}
