// Facts describe where a value came from. They never contain a credential value.
export const unknown = Object.freeze({});
export const fixed = Object.freeze({ fixed: true });
export const symbol = (api) => ({ api });
const normalize = (name) =>
  String(name ?? '')
    .replace(/[_$-]/g, '')
    .toLowerCase();
const passwords =
  /^(?:(?:current|old|new|raw|plain|plaintext|user|account|login|confirm)?password|passwd|passphrase)$/;
const credential =
  /^(?:(?:access|refresh|session|reset|passwordreset|csrf|xsrf|bearer|auth|verification|recovery|invitation|invite|magiclink)token|authorization|httpauthorization|apikey|clientsecret|privatekey|secretaccesskey)$/;
const generation = /^(?:generate|create|make|issue|build|new|get|mint|send)/;
export function tokenRole(name) {
  const n = normalize(name).replace(generation, '');
  if (/^(?:passwordreset|reset|recovery)(?:token|code|key)$/.test(n)) return 'recovery';
  if (/^(?:csrf|xsrf)token$/.test(n)) return 'csrf';
  if (
    /^(?:otp(?:code)?|onetime(?:password|code|token|pin)|(?:verification|mfa|twofactor|login)code)$/.test(
      n,
    )
  )
    return 'one-time';
  if (/^(?:access|refresh|session|bearer|auth|magiclink|invite|invitation)token$/.test(n))
    return 'access';
  return '';
}
export const verifierRole = (n) =>
  /^(?:hashpassword|hashpassphrase|verifypassword|checkpassword|passworddigest|passwordhash|storedpasswordhash|hashedpassword|derivepasswordhash)$/.test(
    normalize(n),
  );
export function sensitivity(name, env = false) {
  const n = normalize(name);
  if (/^(?:nextpublic|vite|public|publishable)/.test(n)) return '';
  if (passwords.test(n)) return 'password';
  if (credential.test(n) || tokenRole(n)) return 'credential';
  if (
    env &&
    /(?:password|apikey|accesstoken|refreshtoken|clientsecret|secretkey|privatekey|signingkey|authtoken|secretaccesskey)$/.test(
      n,
    )
  )
    return 'credential';
  return '';
}
export function sensitive(name, loc, boundary, env = false) {
  const type = sensitivity(name, env);
  if (!type) return unknown;
  const proof = { line: loc.line, origin: boundary + '/' + normalize(name), maybe: false };
  return { secret: proof, ...(type === 'password' && { password: proof }) };
}
export function literal(value) {
  return { ...fixed, constant: value };
}
const traits = ['weak', 'password', 'secret', 'personal', 'verifier'];
function proofList(values, key) {
  return values.map((v) => v[key]).filter(Boolean);
}
function strongest(proofs) {
  return proofs.find((p) => !p.maybe) ?? proofs[0];
}
// Alternatives can represent different executions; concatenation represents a
// single value. A clock prefix attached to an opaque random value cannot prove a predictable token.
export function alternatives(values) {
  if (!values.length) return unknown;
  if (values.every((v) => v === values[0])) return values[0];
  const out = {};
  if (values.every((v) => v.fixed)) out.fixed = true;
  for (const attr of ['api', 'constant', 'helper', 'closure', 'builder', 'fields', 'rest'])
    if (values[0][attr] !== undefined && values.every((v) => v[attr] === values[0][attr]))
      out[attr] = values[0][attr];
  if (
    !out.builder &&
    values[0].builder &&
    values.every((v) => v.builder?.id === values[0].builder.id)
  ) {
    const b = values[0].builder;
    out.builder = {
      ...b,
      password: alternatives(
        values.map((v) => (v.builder.password ? { password: v.builder.password } : unknown)),
      ).password,
    };
  }
  for (const key of traits) {
    const hits = proofList(values, key);
    if (!hits.length) continue;
    const p = strongest(hits);
    out[key] = { ...p, maybe: hits.length !== values.length || hits.some((x) => x.maybe) };
  }
  return out;
}
export function compose(values) {
  const out = {};
  for (const key of ['password', 'secret', 'personal']) {
    const p = strongest(proofList(values, key));
    if (p) out[key] = p;
  }
  const weak = strongest(proofList(values, 'weak'));
  if (weak && values.every((v) => v.fixed || v.weak)) out.weak = weak;
  else if (values.every((v) => v.fixed)) out.fixed = true;
  return out;
}
const person =
  /^(?:account|client|contact|customer|employee|member|patient|person|profile|recipient|user)$/;
const email = /^(?:e?mailaddress|email|primaryemail|personalemail)$/;
const identifiedEmail =
  /^(?:account|client|contact|customer|employee|member|patient|recipient|user)(?:email|emailaddress)$/;
function personalField(name, loc, parent) {
  const n = normalize(name);
  if (identifiedEmail.test(n) || (parent && email.test(n)))
    return { personal: { line: loc.line, origin: 'contact-field/' + n, maybe: false } };
  if (person.test(n)) return bulk('record.person', loc, 'personal');
  return null;
}
function bulk(api, loc, trait = 'secret') {
  return { api, [trait]: { line: loc.line, origin: api, maybe: true, reason: 'bulk-record' } };
}
export function property(base, name, loc) {
  if (base.fields)
    return base.fields.get(name) ?? (base.rest ? property(base.rest, name, loc) : unknown);
  const api = base.api;
  if (api === 'record.person')
    return name === 'get' ? symbol('record.person.get') : (personalField(name, loc, true) ?? unknown);
  if (
    api === 'request' &&
    [
      'headers',
      'cookies',
      'session',
      'body',
      'form',
      'data',
      'args',
      'query',
      'params',
      'GET',
      'POST',
    ].includes(name)
  )
    return bulk('request.' + name, loc);
  if (api === 'request.session') {
    if (name === 'get') return symbol('request.session.get');
    if (['token', 'id', 'sessionid'].includes(normalize(name)))
      return { secret: { line: loc.line, origin: 'request.session/' + normalize(name), maybe: false } };
    return sensitive(name, loc, 'request.session');
  }
  if (api === 'py.flask' && name === 'request') return symbol('request');
  if (api === 'global') return globalValue('js', name);
  if (api === 'cjs.module' && name === 'exports') return symbol('cjs.exports');
  if (
    api === 'py.string' &&
    [
      'ascii_letters',
      'ascii_lowercase',
      'ascii_uppercase',
      'digits',
      'hexdigits',
      'punctuation',
    ].includes(name)
  )
    return fixed;
  if (api === 'py.os.environ' && name === 'get') return symbol(api + '.get');
  if (api === 'node.process.env' || api === 'py.os.environ')
    return sensitive(name, loc, 'environment', true);
  if (
    [
      'request.body',
      'request.query',
      'request.params',
      'request.form',
      'request.args',
      'request.data',
      'request.POST',
      'request.GET',
      'request.headers',
      'request.cookies',
    ].includes(api)
  ) {
    if (['get', 'getlist'].includes(name)) return symbol(api + '.' + name);
    if (
      (api === 'request.headers' && /^(?:cookie|set-cookie)$/i.test(name)) ||
      (api === 'request.cookies' && /^(?:session|sessionid)$/i.test(name))
    )
      return { secret: { line: loc.line, origin: api + '/cookie', maybe: false } };
    return personalField(name, loc, true) ?? sensitive(name, loc, api);
  }
  if (api) return symbol(api + '.' + name);
  return unknown;
}
const standardPython = new Set([
  'random',
  'secrets',
  'hashlib',
  'logging',
  'json',
  'sys',
  'os',
  'time',
  'uuid',
  'string',
  'flask',
]);
export function moduleSymbol(lang, name) {
  if (lang === 'py') return standardPython.has(name) ? symbol('py.' + name) : unknown;
  if (['crypto', 'node:crypto'].includes(name)) return symbol('node.crypto');
  if (['node:console', 'console'].includes(name)) return symbol('js.console');
  if (['node:process', 'process'].includes(name)) return symbol('node.process');
  if (name === 'node:buffer') return symbol('node.buffer');
  return unknown;
}
export function globalValue(lang, name) {
  if (lang === 'py')
    return ['print', 'str', 'int', 'bytes', 'range'].includes(name)
      ? symbol('builtin.' + name)
      : unknown;
  const globals = {
    Math: 'js.Math',
    Date: 'js.Date',
    console: 'js.console',
    process: 'node.process',
    crypto: 'web.crypto',
    globalThis: 'global',
    window: 'global',
    JSON: 'js.JSON',
    TextEncoder: 'web.TextEncoder',
    Buffer: 'node.buffer.Buffer',
    String: 'js.String',
    require: 'js.require',
    module: 'cjs.module',
    exports: 'cjs.exports',
  };
  return Object.hasOwn(globals, name) ? symbol(globals[name]) : unknown;
}
export const requestName = (n) => /^(?:req|request|ctx|context)$/.test(n);
export function parameter(name, loc, fn = '') {
  if (loc.boolean) return unknown;
  if (requestName(name)) return bulk('request', loc);
  if (/^(?:log|logger)$/i.test(name ?? '')) return symbol('callback.logger');
  if (verifierRole(fn) && /^(?:raw|plain|plaintext|candidate|input|value|pw|pwd)$/i.test(name ?? ''))
    return sensitive('password', loc, 'password-verifier-parameter');
  return personalField(name, loc, false) ?? sensitive(name, loc, 'parameter');
}
const digestName = (s) =>
  /^(?:md5|sha1|sha224|sha256|sha384|sha512|sha3224|sha3256|sha3384|sha3512|blake2b|blake2s)$/.test(
    String(s ?? '')
      .toLowerCase()
      .replace(/[-_]/g, ''),
  );
export function knownCall({ api, base, method, args, loc, update }) {
  const first = args[0] ?? unknown;
  if (api === 'js.require' && typeof first.constant === 'string')
    return moduleSymbol('js', first.constant);
  if (api === 'record.person.get' && typeof first.constant === 'string')
    return property(symbol('record.person'), first.constant, loc);
  if (api === 'request.session.get' && typeof first.constant === 'string')
    return property(symbol('request.session'), first.constant, loc);
  if (api === 'py.json.dumps') {
    const result = args.length === 1 ? compose([first]) : alternatives([compose([first]), unknown]);
    for (const key of ['secret', 'personal'])
      if (result[key]) result[key] = { ...result[key], jsonModule: true };
    return result;
  }
  if (api === 'py.logging.getLogger') return symbol('py.logger');
  if (api === 'py.random.Random') return symbol('py.random.instance');
  if (api === 'py.random.SystemRandom' || api === 'py.secrets.SystemRandom')
    return symbol('py.secureRandom');
  if (api === 'web.TextEncoder') return symbol('web.encoder');
  if (api === 'node.crypto.createHash' || api === 'py.hashlib.new' || api?.startsWith('py.hashlib.')) {
    const named = !['node.crypto.createHash', 'py.hashlib.new'].includes(api),
      alg = named ? api.slice('py.hashlib.'.length) : first.constant;
    if (!digestName(alg)) return unknown;
    const payload = named ? first : api === 'py.hashlib.new' ? args[1] : null;
    const builder = {
      id: loc,
      line: loc.line,
      origin: 'digest/' + String(alg).toLowerCase().replace(/[-_]/g, ''),
      password: payload?.password,
    };
    return { builder };
  }
  if (base?.builder && method === 'update') {
    const previous = base.builder,
      next = { ...previous, password: previous.password ?? first.password };
    update(previous, next);
    return { builder: next };
  }
  if (base?.builder && ['digest', 'hexdigest'].includes(method)) {
    const b = base.builder;
    return b.password
      ? {
          verifier: {
            ...b.password,
            operationLine: b.line,
            origin: b.origin + '/' + b.password.origin,
          },
        }
      : unknown;
  }
  if (
    [
      'web.crypto.subtle.digest',
      'node.crypto.webcrypto.subtle.digest',
      'node.crypto.subtle.digest',
    ].includes(api) &&
    digestName(first.constant) &&
    args[1]?.password
  ) {
    const p = args[1].password;
    return {
      verifier: { ...p, operationLine: loc.line, origin: 'digest/' + first.constant + '/' + p.origin },
    };
  }
  if (api === 'js.Date' && !args.length) return symbol('clock.date');
  if (
    [
      'js.Math.random',
      'js.Date.now',
      'clock.date.getTime',
      'clock.date.valueOf',
      'py.time.time',
      'py.time.time_ns',
      'py.uuid.uuid1',
    ].includes(api) ||
    /^py\.random(?:\.instance)?\.(?:random|randrange|randint|getrandbits|choice|choices|uniform)$/.test(
      api ?? '',
    )
  ) {
    if (/\.choices?$/.test(api) && !first.fixed) return unknown;
    return { weak: { line: loc.line, origin: api, maybe: false } };
  }
  if (['py.os.getenv', 'py.os.environ.get'].includes(api) && typeof first.constant === 'string')
    return sensitive(first.constant, loc, 'environment', true);
  if (
    /^request\.(?:headers(?:\.get)?|get|header|(?:form|args|POST|GET|body|data|cookies)\.get)$/.test(
      api ?? '',
    ) &&
    typeof first.constant === 'string'
  ) {
    const owner = api.includes('cookies')
      ? 'request.cookies'
      : /headers|header|^request\.get$/.test(api)
        ? 'request.headers'
        : 'request.body';
    return property(symbol(owner), first.constant, loc);
  }
  if (api === 'js.JSON.stringify') {
    const filter = args[1];
    if (!filter || filter.constant === null) {
      if (!first.fields?.has('toJSON')) return first;
    } else if (
      filter.fields &&
      [...filter.fields.values()].every((v) => typeof v.constant === 'string')
    )
      return compose([...filter.fields.values()].map((v) => property(first, v.constant, loc)));
    return {
      ...(first.secret && { secret: { ...first.secret, maybe: true } }),
      ...(first.personal && { personal: { ...first.personal, maybe: true } }),
    };
  }
  if (
    [
      'web.encoder.encode',
      'node.buffer.Buffer.from',
      'builtin.str',
      'builtin.bytes',
      'js.String',
    ].includes(api)
  )
    return first;
  if (['js.Math.floor', 'js.Math.ceil', 'js.Math.trunc', 'js.Math.round', 'builtin.int'].includes(api))
    return first.weak ? { weak: first.weak } : first.fixed ? fixed : unknown;
  if (base && ['encode', 'decode', 'toString', 'hex'].includes(method) && args.every((a) => a.fixed))
    return base;
  if (
    base &&
    ['slice', 'substr', 'substring', 'toFixed', 'padStart', 'padEnd'].includes(method) &&
    base.weak &&
    args.every((a) => a.fixed)
  )
    return { weak: base.weak };
  if (method === 'join' && (base?.fixed || base?.weak) && args.every((a) => a.fixed || a.weak))
    return compose([base, ...args]);
  if (method === 'format' && typeof base?.constant === 'string') return compose([base, ...args]);
  return unknown;
}
export const loggerApi = (api) =>
  /^(?:js\.console\.(?:log|info|warn|error|debug|trace|dir|table)|py\.(?:logging|logger)\.(?:debug|info|warning|warn|error|exception|critical|log))$/.test(
    api ?? '',
  );

export const loggingCallback = (api) =>
  /^callback\.logger(?:\.(?:debug|log|info|warn|warning|error|exception|critical|trace))?$/.test(
    api ?? '',
  );
