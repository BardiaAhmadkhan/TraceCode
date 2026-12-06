const compoundWords = new Set(
  'if then else elif fi case esac for while until do done function { }'.split(' '),
);
// Recognize a small shell grammar without running it. Unsupported compound syntax
// marks an analysis boundary. Line coordinates belong to the literal input.
export function shellShape(source, flavor = 'sh') {
  const steps = [],
    pieces = [],
    redirects = [];
  let words = [],
    word = '',
    quote = '',
    quoted = false,
    dynamic = false,
    uncertain = false,
    unsupported = false;
  let line = 1,
    start = 1,
    nextJoin = '',
    pendingRedirect = '',
    outputs = [],
    wordFlags = [],
    started = false;
  function token() {
    if (!word && !quoted) return;
    if (pendingRedirect === '>') {
      outputs.push({ target: word, dynamic });
      redirects.push(word);
    } else if (!pendingRedirect) {
      words.push(word);
      wordFlags.push(dynamic);
    }
    pendingRedirect = '';
    word = '';
    quoted = false;
    dynamic = false;
  }
  function end(join) {
    token();
    if (words.length || outputs.length) {
      pieces.push(words);
      steps.push({ words, wordFlags, outputs, line: start, join: nextJoin });
      nextJoin = join;
    } else if (join !== '\n') nextJoin = join;
    words = [];
    outputs = [];
    wordFlags = [];
    started = false;
  }
  let i = 0;
  for (; i < source.length && steps.length < 48; i++) {
    const c = source[i],
      next = source[i + 1];
    if (!started && !/\s/.test(c)) {
      start = line;
      started = true;
    }
    if (quote) {
      if (c === quote) {
        quote = '';
        continue;
      }
      if (
        c === '\\' &&
        quote === '"' &&
        flavor === 'sh' &&
        ['"', '\\', '$', '\x60', '\n'].includes(next)
      ) {
        i++;
        if (next === '\n') {
          line++;
        } else word += next;
        continue;
      }
      if (quote !== "'" && /[$\x60%]/.test(c)) {
        dynamic = true;
        uncertain = true;
      }
      if (c === '\n') line++;
      word += c;
      continue;
    }
    if (c === '#' && !word && !quoted && flavor === 'sh') {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      quoted = true;
      continue;
    }
    if (c === '\\' && flavor === 'sh' && next) {
      i++;
      if (next === '\n') line++;
      else word += next;
      continue;
    }
    if (c === '>' || c === '<') {
      token();
      if ((c === '<' && next === '<') || next === '&') {
        unsupported = true;
        break;
      }
      pendingRedirect = c;
      if (next === c) i++;
      continue;
    }
    if (c === '\n' || c === ';' || c === '|' || c === '&') {
      const join = next === c && ['|', '&', ';'].includes(c) ? c + source[++i] : c;
      end(join);
      if (c === '\n') line++;
      continue;
    }
    if (/\s/.test(c)) {
      token();
      continue;
    }
    if (/[$\x60%*?()[\]{}]/.test(c)) {
      dynamic = true;
      uncertain = true;
    }
    if (c === '\x60' || (c === '$' && next === '(') || c === '(' || c === ')') {
      unsupported = true;
      break;
    }
    word += c;
    if (words.length > 95) {
      unsupported = true;
      break;
    }
  }
  const completed = steps.length;
  const incomplete =
    unsupported || !!quote || (!!pendingRedirect && !word && !quoted) || i < source.length;
  end('');
  const compound = steps.findIndex((s) => compoundWords.has(s.words[0]));
  unsupported ||= incomplete || compound >= 0;
  const known = Math.min(incomplete ? completed : steps.length, compound < 0 ? steps.length : compound);
  return { pieces, steps, redirects, uncertain: uncertain || unsupported, unsupported, known };
}
const short = (v) =>
  String(v)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
    .slice(0, 100);
export function effectTargets(args, display = short) {
  const vals = args.filter((v) => v && !v.startsWith('-') && !/^\/[a-z]$/i.test(v)).slice(0, 3);
  return vals.map((v) =>
    /^(?:https?|ssh):\/\//i.test(v)
      ? (() => {
          try {
            return new URL(v).hostname;
          } catch {
            return 'an external location';
          }
        })()
      : display(v),
  );
}
export function contradicts(effect, detail) {
  const hazards = [...(effect.hazards ?? []), ...(effect.conditionalHazards ?? [])];
  const claim = (detail.what + ' ' + detail.effect).toLowerCase();
  if (
    hazards.includes('credential') &&
    /\b(?:uses? no (?:credentials|authentication information)|does not (?:use|include) (?:any )?(?:credentials|authentication information))\b/.test(
      claim,
    )
  )
    return true;
  const writeClaim =
    effect.execution === 'offline-copy'
      ? claim.replace(
          /\b(?:your|the) (?:original (?:project|files|folder)|working folder|host files) (?:remains?|stays?|is|are) read[- ]only\b/g,
          '',
        )
      : claim;
  const networkClaim =
    effect.execution === 'offline-copy'
      ? claim.replace(
          /(?:the |this )?(?:isolated |temporary |offline )?(?:sandbox|copy|container|environment) (?:has|runs with) no network (?:access|connection)s?\b|no network access (?:is available )?(?:in|from|inside) (?:the |this )(?:isolated |temporary |offline )?(?:sandbox|copy|container|environment)\b/g,
          '',
        )
      : claim;
  if (
    hazards.some((s) =>
      ['remove', 'replace', 'install', 'history', 'data', 'settings', 'output', 'remote'].includes(s),
    ) &&
    /\b(?:only reads?|read[- ]only|cannot (?:modify|change|delete) any(?:thing| files)|no side effects|zero risk)\b/i.test(
      writeClaim,
    )
  )
    return true;
  if (
    hazards.some((h) => h === 'network' || h === 'publish') &&
    /\b(?:makes? no network (?:calls|requests|connections)|no network (?:access|requests|calls|connections)|does (?:not|n’t|n't) (?:contact|connect to) (?:any|another)|never leaves (?:this|the) computer)\b/i.test(
      networkClaim,
    )
  )
    return true;
  return false;
}
