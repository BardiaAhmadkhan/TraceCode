import { publicPackage } from './package-address.js';

export function scriptIntegrity(integrity) {
  if (!integrity || integrity.length > 2048) return null;
  const groups = new Map();
  for (const token of integrity.trim().split(/\s+/)) {
    const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/_-]+)={0,2}$/.exec(token);
    if (!match) continue;
    const [, algorithm, encoded] = match;
    if (encoded.length !== { sha256: 43, sha384: 64, sha512: 86 }[algorithm]) continue;
    if (!groups.has(algorithm)) groups.set(algorithm, new Set());
    groups.get(algorithm).add(encoded.replaceAll('+', '-').replaceAll('/', '_'));
  }
  for (const algorithm of ['sha512', 'sha384', 'sha256']) {
    const hashes = groups.get(algorithm);
    if (!hashes) continue;
    if (hashes.size > 8) return null;
    return { algorithm, hashes: [...hashes] };
  }
  return null;
}

// This function also runs in the synchronous preview bootstrap. Keep its inputs
// explicit so the HTML parser and a script created after page load agree.
export function previewScriptPath(value, base, type, integrity, aliases, captured) {
  if (typeof value !== 'string' || !/^(?:https:)?\/\//i.test(value.trim())) return null;
  const kind = (type || '').trim().toLowerCase();
  if (
    ![
      '',
      'text/javascript',
      'application/javascript',
      'text/ecmascript',
      'application/ecmascript',
      'module',
    ].includes(kind)
  )
    return null;
  let url;
  try {
    const source = value.trim();
    url = new URL(source.startsWith('//') ? 'https:' + source : source, base);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.origin === new URL(base).origin
    )
      return null;
    url.hash = '';
  } catch {
    return null;
  }
  if (kind !== 'module' && Object.hasOwn(aliases, url.href)) return aliases[url.href];
  const proof = captured && kind !== 'module' && scriptIntegrity(integrity);
  const release = publicPackage(value);
  if (release)
    return release.path + (proof ? '?proof=' + proof.algorithm + '-' + proof.hashes.join('.') : '');
  if (!proof) return null;
  let name;
  try {
    name = decodeURIComponent(url.pathname.split('/').pop());
  } catch {
    return null;
  }
  // No external host, query, credentials or filesystem path reaches the server.
  const leaf = /^[\w@.-]{1,160}\.m?js$/i.test(name) && !name.startsWith('.') ? name : 'script.js';
  return '/.tracecode/libraries/sri/' + proof.algorithm + '/' + proof.hashes.join('.') + '/' + leaf;
}

export function installScriptResolution(resolve, aliases) {
  const captured = document.currentScript?.hasAttribute('data-captured-scripts') ?? false;
  window[Symbol.for('tracecode.studio.package-url')] = (value) => {
    const ref = publicPackage(value);
    return ref ? location.origin + ref.path : undefined;
  };
  const proto = HTMLScriptElement.prototype;
  const src = Object.getOwnPropertyDescriptor(proto, 'src');
  if (!src?.set || !src.configurable) return;
  const setAttribute = proto.setAttribute;
  const addresses = new WeakMap();
  function translate(element, value) {
    const original = value instanceof URL ? value.href : value;
    const local = resolve(
      original,
      document.baseURI,
      element.type,
      element.integrity,
      aliases,
      captured,
    );
    const next = local ? location.origin + local : value;
    if (typeof original === 'string' && /^(?:https:)?\/\//i.test(original.trim()))
      addresses.set(element, { original, assigned: local ? next : original });
    else addresses.delete(element);
    return next;
  }
  function refresh(element) {
    const previous = addresses.get(element);
    if (!previous || element.isConnected || element.getAttribute('src') !== previous.assigned) return;
    const next = translate(element, previous.original);
    if (next !== previous.assigned) setAttribute.call(element, 'src', next);
  }
  Object.defineProperty(proto, 'src', {
    ...src,
    set(value) {
      src.set.call(this, translate(this, value));
    },
  });
  for (const name of ['integrity', 'type']) {
    const prop = Object.getOwnPropertyDescriptor(proto, name);
    if (prop?.set && prop.configurable)
      Object.defineProperty(proto, name, {
        ...prop,
        set(value) {
          prop.set.call(this, value);
          refresh(this);
        },
      });
  }
  Object.defineProperty(proto, 'setAttribute', {
    configurable: true,
    writable: true,
    value(name, value) {
      if (!(this instanceof HTMLScriptElement)) return setAttribute.call(this, name, value);
      const key = typeof name === 'string' ? name.toLowerCase() : '';
      const result = setAttribute.call(this, name, key === 'src' ? translate(this, value) : value);
      if (key === 'integrity' || key === 'type') refresh(this);
      return result;
    },
  });
}
