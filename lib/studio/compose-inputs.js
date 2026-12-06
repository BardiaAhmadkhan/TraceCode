import { composeLiteral } from './compose-values.js';
import path from 'node:path';
import { isIP } from 'node:net';

const posix = path.posix;
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
export function localPath(base, relative) {
  if (
    typeof relative !== 'string' ||
    relative.includes('\\') ||
    relative.includes('\0') ||
    posix.isAbsolute(relative) ||
    /^[a-z][a-z+.-]*:/i.test(relative)
  )
    throw new Error('Build contexts must be inside the selected project.');
  const resolved = posix.normalize(posix.join(base, relative));
  if (resolved === '..' || resolved.startsWith('../'))
    throw new Error('A build context leaves the selected folder.');
  return resolved === '.' ? '' : resolved;
}
export function serviceNetworks(service, definitions) {
  const spec = service.networks ?? ['default'];
  if (typeof spec !== 'object' || spec === null) throw Error('Invalid Compose network membership.');
  if (Array.isArray(spec) && !spec.every((n) => typeof n === 'string'))
    throw Error('Use named Compose networks.');
  const entries = Array.isArray(spec) ? spec.map((n) => [n, null]) : Object.entries(spec);
  if (!entries.length) entries.push(['default', null]);
  if (entries.length > 12) throw Error('Too many networks attached to a service.');
  return entries.map(([name, options]) => {
    if (
      typeof name !== 'string' ||
      !safeName.test(name) ||
      (name !== 'default' && !Object.hasOwn(definitions ?? {}, name))
    )
      throw Error('Unknown Compose network ' + name + '.');
    const network = Object.hasOwn(definitions ?? {}, name) ? definitions[name] : null;
    if (
      network != null &&
      (typeof network !== 'object' ||
        Array.isArray(network) ||
        Object.keys(network).some((k) => !['driver', 'internal'].includes(k) && !k.startsWith('x-')) ||
        (network.driver && network.driver !== 'bridge') ||
        (network.internal != null && typeof network.internal !== 'boolean'))
    )
      throw Error('Network ' + name + ' requires settings outside the private sandbox.');
    if (
      options != null &&
      (typeof options !== 'object' ||
        Array.isArray(options) ||
        Object.keys(options).some((k) => k !== 'aliases' && !k.startsWith('x-')))
    )
      throw Error('Unsupported attachment to network ' + name + '.');
    const aliases = options?.aliases ?? [];
    if (
      !Array.isArray(aliases) ||
      aliases.length > 32 ||
      aliases.some((a) => typeof a !== 'string' || !safeName.test(a))
    )
      throw Error('Invalid private network alias.');
    return { name, aliases: [...new Set(aliases)] };
  });
}
function range(value, optional) {
  if (optional && (value == null || value === '' || String(value) === '0')) return '';
  const spec = composeLiteral(value),
    m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(spec);
  if (
    !m ||
    +m[1] < 1 ||
    +(m[2] ?? m[1]) > 65535 ||
    +m[1] > +(m[2] ?? m[1]) ||
    +(m[2] ?? m[1]) - m[1] >= 128
  )
    throw Error('Invalid or oversized Compose port range.');
  return m[2] && +m[2] !== +m[1] ? Number(m[1]) + '-' + Number(m[2]) : String(Number(m[1]));
}
export function composePort(value) {
  let ip = '',
    target,
    published,
    protocol = 'tcp',
    application;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (
      Object.keys(value).some(
        (k) =>
          !['host_ip', 'target', 'published', 'protocol', 'mode', 'app_protocol', 'name'].includes(k) &&
          !k.startsWith('x-'),
      )
    )
      throw Error('Unsupported Compose port setting.');
    ({ host_ip: ip = '', target, published, protocol = 'tcp', app_protocol: application } = value);
  } else {
    const m =
      /^(?:(?:\[([a-f0-9:]+)\]|(\d+(?:\.\d+){3})):)?(?:(\d+(?:-\d+)?):)?(\d+(?:-\d+)?)(?:\/(tcp|udp))?$/i.exec(
        composeLiteral(value),
      );
    if (!m) throw Error('Invalid Compose port declaration.');
    ip = m[1] ?? m[2] ?? '';
    published = m[3];
    target = m[4];
    protocol = m[5] ?? 'tcp';
  }
  if (typeof ip === 'string') ip = composeLiteral(ip);
  if (typeof ip !== 'string' || (ip && !isIP(ip)) || !['tcp', 'udp'].includes(protocol))
    throw Error('Invalid Compose port address or protocol.');
  return { ip, target: range(target, false), published: range(published, true), protocol, application };
}
export function expandPort(mapping) {
  const span = (s) => s.split('-').map(Number);
  const [first, last = first] = span(mapping.target),
    [pub, end = pub] = span(mapping.published);
  if (pub && first !== last && last - first !== end - pub)
    throw Error('Compose port ranges have different sizes.');
  return Array.from({ length: last - first + 1 }, (_, i) => ({
    ...mapping,
    target: first + i,
    published: pub && (first !== last || pub === end) ? pub + i : 0,
  }));
}
export function commandWords(input) {
  if (typeof input !== 'string' || input.length > 8192 || /[\0\r\n$;&|<>\x60\\]/.test(input))
    throw Error('Use an explicit argument array for this Compose command.');
  const words = [];
  let word = '',
    quote = '',
    started = false;
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
      continue;
    }
    if (char === '"' || char === "'") {
      started = true;
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        words.push(word);
        word = '';
        started = false;
      }
      continue;
    }
    started = true;
    word += char;
  }
  if (quote) throw Error('Unclosed quote in Compose command.');
  if (started) words.push(word);
  if (words.length > 128) throw Error('The Compose command exceeds the argument limit.');
  return words;
}
function duration(s) {
  if (typeof s !== 'string' || !/^(?:\d+(?:\.\d+)?(?:ms|us|ns|s|m|h))+$/.test(s))
    throw Error('Invalid duration in Compose health check.');
  let ns = 0;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|us|ns|s|m|h)/g))
    ns += Number(m[1]) * { ns: 1, us: 1e3, ms: 1e6, s: 1e9, m: 6e10, h: 36e11 }[m[2]];
  if (!Number.isSafeInteger(ns) || ns <= 0 || ns > 36e11)
    throw Error('Health check duration exceeds its limit.');
  return ns;
}
export function serviceHealth(h) {
  if (h == null) return;
  if (
    typeof h !== 'object' ||
    Object.keys(h).some(
      (k) => !['test', 'interval', 'timeout', 'retries', 'start_period', 'disable'].includes(k),
    )
  )
    throw Error('Unsupported Compose health check.');
  if (h.disable === true || (Array.isArray(h.test) && h.test.length === 1 && h.test[0] === 'NONE'))
    return { instruction: 'HEALTHCHECK NONE', probe: { Test: ['NONE'] } };
  const test = typeof h.test === 'string' ? ['CMD-SHELL', h.test] : h.test;
  if (
    !Array.isArray(test) ||
    !['CMD', 'CMD-SHELL'].includes(test[0]) ||
    test.length < 2 ||
    test.length > 64 ||
    test.slice(1).some((x) => typeof x !== 'string' || /[\0\r\n]/.test(x) || x.length > 2048) ||
    (test[0] === 'CMD-SHELL' && (test.length !== 2 || /[\\\x60]\s*$/.test(test[1])))
  )
    throw Error('A health check needs a complete literal test.');
  const flags = [],
    probe = { Test: test };
  for (const [key, field] of [
    ['interval', 'Interval'],
    ['timeout', 'Timeout'],
    ['start_period', 'StartPeriod'],
  ]) {
    if (h[key] !== undefined) {
      probe[field] = duration(h[key]);
      flags.push('--' + key.replace('_', '-') + '=' + h[key]);
    }
  }
  if (h.retries !== undefined) {
    if (!Number.isInteger(h.retries) || h.retries < 1 || h.retries > 100)
      throw Error('Invalid Compose health retry count.');
    probe.Retries = h.retries;
    flags.push('--retries=' + h.retries);
  }
  const values = test.slice(1).map(composeLiteral);
  probe.Test = [test[0], ...values];
  const cmd = test[0] === 'CMD' ? JSON.stringify(values) : values[0];
  return { instruction: ['HEALTHCHECK', ...flags, 'CMD', cmd].join(' '), probe };
}
export function serviceMount(v, dir, all, definitions, localPath) {
  let source,
    target,
    readOnly = false,
    type;
  if (typeof v === 'string') {
    const pieces = composeLiteral(v).split(':');
    if (pieces.length > 3 || (pieces.length === 3 && !['ro', 'rw'].includes(pieces[2])))
      throw Error('Unsupported host mount or mount mode.');
    if (pieces.length === 1) target = pieces[0];
    else [source, target] = pieces;
    readOnly = pieces[2] === 'ro';
    type = source && /^(?:\.{1,2}(?:\/|$)|\/)/.test(source) ? 'bind' : 'volume';
  } else {
    if (
      !v ||
      !['bind', 'volume'].includes(v.type) ||
      Object.keys(v).some((k) => !['type', 'source', 'target', 'read_only'].includes(k)) ||
      (v.read_only !== undefined && typeof v.read_only !== 'boolean')
    )
      throw Error('Unsupported host mount or mount options.');
    ({ source, target, type } = v);
    if (typeof source === 'string') source = composeLiteral(source);
    if (typeof target === 'string') target = composeLiteral(target);
    readOnly = v.read_only === true;
  }
  if (
    typeof target !== 'string' ||
    !/^\/[A-Za-z0-9_.\/-]+$/.test(target) ||
    posix.normalize(target) !== target ||
    target.endsWith('/') ||
    /^\/(?:proc|sys|dev|etc|run|var\/run|\.tracecode-inputs)(?:\/|$)/.test(target)
  )
    throw Error('Unsupported host mount destination.');
  if (type === 'bind') {
    if (typeof source !== 'string' || !/^\.{1,2}(?:\/|$)/.test(source))
      throw Error('A host mount outside the project is unavailable.');
    const input = localPath(dir, source);
    const file = all.has(input);
    if (!file && ![...all.keys()].some((p) => !input || p.startsWith(input + '/')))
      throw Error('The relative mount has no captured input: ' + source);
    return { source: input, target, readOnly, projection: file ? 'file' : 'directory' };
  }
  if (
    source &&
    (!safeName.test(source) ||
      Object.keys(definitions?.[source] ?? {}).some((k) => !k.startsWith('x-')))
  )
    throw Error('External volumes and host volume driver options are unsupported.');
  return { source: source || null, target, ...(readOnly && { readOnly: true }) };
}
