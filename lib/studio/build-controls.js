import { createHash } from 'node:crypto';
import path from 'node:path';
export const buildRuleId = (file) =>
  createHash('sha256')
    .update('docker-build-control\0' + file)
    .digest('hex');
const posix = path.posix;
export function buildInputs(files, service) {
  const relative = posix.relative(service.context || '.', service.dockerfile);
  const external = relative === '..' || relative.startsWith('../');
  const specific = service.dockerfile + '.dockerignore';
  const standard = posix.join(service.context || '.', '.dockerignore');
  return {
    external,
    relative,
    ignore: files.has(specific) ? specific : files.has(standard) ? standard : null,
    recipe: external ? 'recipe/' + posix.basename(service.dockerfile) : 'context/' + relative,
  };
}
export function unavailableBuildInput(snapshot, service) {
  if (!service.dockerfile || !snapshot.unavailableBuildRules?.size) return false;
  const specific = service.dockerfile + '.dockerignore';
  if (snapshot.files.has(specific)) return false;
  if (snapshot.unavailableBuildRules.has(buildRuleId(specific))) return true;
  const standard = posix.join(service.context || '.', '.dockerignore');
  return !snapshot.files.has(standard) && snapshot.unavailableBuildRules.has(buildRuleId(standard));
}
export const unavailableBuildMessage =
  'A Docker ignore file for this build was excluded from the capture. Use an accessible, regular ignore file so the sandbox can apply the project’s build rules.';
// Directory contexts let the native Docker client handle its exact ignore dialect.
// Source ownership queries only use ignore decisions we can establish locally.
// A complex pattern leaves the decision to Docker and cannot establish a source link.
function segmentMatch(pattern, text) {
  let p = 0,
    t = 0,
    star = -1,
    retry = 0;
  while (t < text.length) {
    if (pattern[p] === '*') {
      star = p++;
      retry = t;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++retry;
    } else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}
function matchPath(pattern, names) {
  let prev = new Uint8Array(names.length + 1);
  prev[0] = 1;
  for (const [at, part] of pattern.entries()) {
    const next = new Uint8Array(prev.length);
    if (part === '**') {
      const trailing = at > 0 && at === pattern.length - 1;
      next[0] = trailing ? 0 : prev[0];
      for (let i = 1; i < prev.length; i++) next[i] = (trailing ? prev[i - 1] : prev[i]) || next[i - 1];
    } else
      for (let j = 1; j < prev.length; j++)
        if (prev[j - 1] && segmentMatch(part, names[j - 1])) next[j] = 1;
    prev = next;
  }
  // A matching ancestor affects its children too.
  return prev.subarray(1).includes(1);
}
export function buildIgnore(text) {
  if (!text) return () => false;
  if (text.length > 131072) return () => null;
  const rules = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!raw.trim() || raw.startsWith('#')) continue;
    const row = raw.trim(),
      invert = row.startsWith('!');
    const value = (invert ? row.slice(1).trim() : row).replace(/^\/+|\/+$/g, '');
    if (!value || value === '.') continue;
    const parts = value.split('/');
    const exact =
      parts.length <= 64 &&
      parts.every(
        (p) =>
          p &&
          p !== '.' &&
          p !== '..' &&
          p.length <= 256 &&
          !/[\\[\]{}]/.test(p) &&
          (!p.includes('**') || p === '**'),
      );
    const literal = exact && !/[?*]/.test(value) ? value : null;
    const prefix = exact && /^[^?*]+\/\*\*$/.test(value) ? value.slice(0, -2) : null;
    rules.push({ parts: exact ? parts : null, literal, prefix, excluded: !invert });
    if (rules.length > 256) return () => null;
  }
  return (name) => {
    const parts = name.split('/');
    if (parts.length > 80 || name.length > 4096 || /[^\x20-\x7e]/.test(name)) return null;
    let state = false;
    for (const r of rules) {
      if (!r.parts) {
        if (r.excluded !== state) state = null;
      } else if (
        r.literal
          ? name === r.literal || name.startsWith(r.literal + '/')
          : r.prefix
            ? name.startsWith(r.prefix)
            : matchPath(r.parts, parts)
      )
        state = r.excluded;
    }
    return state;
  };
}
