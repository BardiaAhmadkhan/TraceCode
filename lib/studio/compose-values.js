// Compose's project environment is deliberately empty. Resolve authored defaults
// without looking up a shell variable, reading an env file, or evaluating a command.
export function composeLiteral(input) {
  const source = String(input);
  if (!source.includes('$')) {
    if (source.includes('\0')) throw Error('Invalid Compose literal.');
    return source;
  }
  let at = 0,
    remaining = 16384;
  function value(depth, needed) {
    if (depth > 12) throw Error('Compose interpolation is nested too deeply.');
    let result = '';
    while (at < source.length) {
      if (--remaining < 0) throw Error('Compose interpolation exceeds its inspection limit.');
      const c = source[at++];
      if (c === '\0') throw Error('Invalid Compose literal.');
      if (depth && c === '}') return result;
      if (c !== '$') {
        if (needed) result += c;
        continue;
      }
      if (source[at] === '$') {
        at++;
        if (needed) result += '$';
        continue;
      }
      if (source[at++] !== '{')
        throw Error('Use a literal default for an external Compose environment value.');
      const m = /^[A-Za-z_]\w*/.exec(source.slice(at));
      if (!m) throw Error('Invalid Compose variable expression.');
      at += m[0].length;
      const operator = /^(:?[-+?])/.exec(source.slice(at))?.[1];
      if (!operator) {
        if (source[at++] !== '}') throw Error('Unsupported Compose variable expression.');
        if (needed)
          throw Error('Compose requires an external value for ' + m[0] + '. Set a literal default.');
        continue;
      }
      at += operator.length;
      const fallback = operator.endsWith('-');
      const replacement = value(depth + 1, needed && fallback);
      if (needed && operator.endsWith('?'))
        throw Error('Compose requires an external value for ' + m[0] + '. Set a literal default.');
      if (needed && fallback) result += replacement;
    }
    if (depth) throw Error('Unclosed Compose variable expression.');
    return result;
  }
  return value(0, true);
}
