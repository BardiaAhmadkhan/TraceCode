import { projectRelative } from './command-arguments.js';
import { projectPath } from './project-path.js';

const curlOptions = new Map(
  Object.entries({
    '--url': 'url',
    '-o': 'out',
    '--output': 'out',
    '-D': 'out',
    '--dump-header': 'out',
    '-b': 'cookie',
    '--cookie': 'cookie',
    '-c': 'jar',
    '--cookie-jar': 'jar',
    '--cert': 'identity',
    '--key': 'identity',
    '--proxy-header': 'header',
    '-T': 'in',
    '--upload-file': 'in',
    '-d': 'data',
    '--data': 'data',
    '--data-ascii': 'data',
    '--data-binary': 'data',
    '--json': 'data',
    '--data-raw': 'body',
    '--data-urlencode': 'encoded',
    '-F': 'form',
    '--form': 'form',
    '--form-string': 'body',
    '-X': 'method',
    '--request': 'method',
    '-H': 'header',
    '--header': 'header',
    '-u': 'auth',
    '--user': 'auth',
    '-U': 'auth',
    '--proxy-user': 'auth',
    '--oauth2-bearer': 'auth',
    '--connect-timeout': 'skip',
    '--max-time': 'skip',
    '-m': 'skip',
    '-A': 'skip',
    '--user-agent': 'skip',
  }),
);
const psOptions = new Map(
  Object.entries({
    '-uri': 'url',
    '-infile': 'in',
    '-outfile': 'out',
    '-body': 'body',
    '-method': 'method',
    '-headers': 'header',
    '-credential': 'auth',
    '-token': 'auth',
    '-contenttype': 'skip',
    '-timeoutsec': 'skip',
  }),
);
const switches = new Set([
  '--silent',
  '--show-error',
  '--fail',
  '--fail-with-body',
  '--location',
  '--head',
  '--include',
  '--compressed',
  '--no-progress-meter',
  '-usebasicparsing',
  '-passthru',
  '-noproxy',
]);
const sensitiveHeader = /^(?:(?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-auth-token)\s*:/i;
function publicPath(cwd, value) {
  const rel = projectRelative(cwd, value);
  if (!rel || /[\x00-\x1f\x7f]/.test(rel)) return null;
  try {
    return projectPath(rel);
  } catch {
    return null;
  }
}
// This interpreter only describes a transfer request. Separate curl operations
// keep independent operands. Unknown option arity ends destination attribution.
export function reviewTransfer(command, args, { cwd, dynamic }, mark, add, boundary) {
  const curl = command === 'curl';
  if (!curl && !['invoke-webrequest', 'invoke-restmethod'].includes(command)) return false;
  const table = curl ? curlOptions : psOptions;
  let peers = new Set(),
    inputs = new Set(),
    outputs = new Set(),
    uncertain = false,
    literalOnly = false;
  function finish() {
    const named = !uncertain && peers.size === 1 ? [...peers][0] : null;
    for (const input of inputs)
      add(
        named
          ? 'The request naming ' + named + ' reads data from ' + input + '.'
          : 'The request reads data from ' + input + '.',
      );
    for (const out of outputs)
      add(
        named
          ? 'The response requested from ' + named + ' may be written to ' + out + '.'
          : 'The response may be written to ' + out + '.',
      );
    if (!uncertain && peers.size && (!named || (!inputs.size && !outputs.size)))
      add('The request names ' + [...peers].join(', ') + '.');
    peers = new Set();
    inputs = new Set();
    outputs = new Set();
    uncertain = false;
    literalOnly = false;
  }
  function peer(value) {
    try {
      const u = new URL(value);
      if (['http:', 'https:'].includes(u.protocol) && u.hostname) peers.add(u.hostname);
      else uncertain = true;
    } catch {
      uncertain = true;
    }
  }
  function file(value, input, changing) {
    mark(input ? 'publish' : 'output');
    if (changing) {
      boundary('A transfer path is determined at runtime.');
      return;
    }
    if (curl && input && value === '-') {
      inputs.add('standard input');
      return;
    }
    const name = publicPath(cwd, value);
    (input ? inputs : outputs).add(name ?? 'a file');
  }
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    let word = curl ? raw : raw.toLowerCase(),
      value,
      changing = !!dynamic?.[i + 1];
    if (!literalOnly && curl && word === '--next') {
      finish();
      continue;
    }
    if (!literalOnly && word === '--') {
      literalOnly = true;
      continue;
    }
    if (literalOnly || !word.startsWith('-')) {
      if (changing) uncertain = true;
      else peer(raw);
      continue;
    }
    if (switches.has(word) || (curl && /^-[fsSLiI]+$/.test(word))) continue;
    if (curl && (word === '-O' || word === '--remote-name')) {
      mark('output');
      add('The response can be saved under a server-derived name.');
      continue;
    }
    const eq = curl && word.startsWith('--') ? word.indexOf('=') : -1;
    if (eq > 0) {
      value = raw.slice(eq + 1);
      word = word.slice(0, eq);
    } else if (curl && word.length > 2 && !word.startsWith('--') && table.has(word.slice(0, 2))) {
      value = raw.slice(2);
      word = word.slice(0, 2);
    }
    const role = table.get(word);
    if (!role) {
      uncertain = true;
      boundary('Part of the transfer configuration could not be resolved.');
      break;
    }
    if (value === undefined) {
      value = args[++i];
      changing ||= !!dynamic?.[i + 1];
    }
    if (value === undefined) {
      uncertain = true;
      boundary('A transfer option is missing its value.');
      break;
    }
    if (role === 'url') {
      if (changing) uncertain = true;
      else peer(value);
    } else if (role === 'out') {
      if (!curl || value !== '-') file(value, false, changing);
    } else if (role === 'in') file(curl && value === '.' ? '-' : value, true, changing);
    else if (['data', 'encoded', 'form', 'body'].includes(role)) {
      mark('publish');
      let operand;
      if (role === 'data' && value.startsWith('@')) operand = value.slice(1);
      if (role === 'encoded') {
        const m = /^[^=@]*@(.+)$/.exec(value);
        if (m) operand = m[1];
      }
      if (role === 'form') {
        const m = /^[^=]+=[@<]([^;,"]+)$/.exec(value);
        if (m) operand = m[1];
      }
      if (operand !== undefined) file(operand, true, changing);
      else add('The request includes a body or form value.');
    } else if (role === 'jar') {
      mark('credential');
      if (!curl || value !== '-') file(value, false, changing);
    } else if (role === 'cookie' || role === 'identity') {
      mark('credential');
      if (!changing && (role === 'identity' || !value.includes('=')))
        add('The request refers to a local authentication file.');
    } else if (role === 'auth' || (role === 'header' && sensitiveHeader.test(value))) {
      mark('credential');
    } else if (role === 'header' && curl && value.startsWith('@')) {
      mark('publish');
      add('The request takes header values from a file.');
    } else if (role === 'method' && /^(post|put|patch|delete)$/i.test(value)) {
      mark('remote');
    }
  }
  finish();
  return true;
}
