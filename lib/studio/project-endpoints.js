import { createHash } from 'node:crypto';

const prefix = '/.tracecode/services/';
const startupStageLimits = {
  scanning: 330000,
  building: 360000,
  installing: 360000,
  provisioning: 180000,
  preparing: 330000,
};
const legacy = '/.tracecode/service';
const segment = (path, base) => !base || path === base || path.startsWith(base + '/');
export const connectionsOf = (target) =>
  target?.companions ?? (target?.companion ? [target.companion] : []);
export const endpointKey = (id, service, port) =>
  createHash('sha256')
    .update(JSON.stringify([id, service, port]))
    .digest('hex')
    .slice(0, 24);
export function publicRoutes(target) {
  return connectionsOf(target).flatMap((s) =>
    s.routes.map((r) => ({
      origin: r.origin,
      prefix: r.prefix,
      relative: r.relative,
      upstream: r.upstream ?? r.prefix,
      key: s.key,
    })),
  );
}
// A page can render before its private services. Hold the original HTTP request
// until its own first readiness result, with no retry or persistent request body.
export class EndpointStartup {
  constructor(
    links,
    { now = () => performance.now(), schedule = setTimeout, unschedule = clearTimeout } = {},
  ) {
    this.clock = { now, schedule, unschedule };
    this.stageUntil = 0;
    this.rearm = new Set();
    this.pending = new Map(links.map((link) => [link.key, new Set()]));
    this.waiting = 0;
  }
  // Runner-owned transitions may extend the wait. Output and status polling
  // cannot renew it. Earlier services on this serial startup path are genuine
  // prerequisites for endpoints still in the queue.
  progress(owner, phase, allowance) {
    const stage = owner + '|' + phase;
    if (this.stage === stage || !this.pending.size) return;
    this.stage = stage;
    const window =
      phase === 'scanning' && Number.isSafeInteger(allowance)
        ? Math.max(startupStageLimits.scanning, Math.min(930000, allowance))
        : (startupStageLimits[phase] ?? 90000);
    this.stageUntil = this.clock.now() + window;
    for (const arm of this.rearm) arm();
  }
  wait(key, response) {
    const listeners = this.pending.get(key);
    if (!listeners) return true;
    if (response.destroyed || this.waiting >= 24) return false;
    return new Promise((resolve) => {
      const { now, schedule, unschedule } = this.clock;
      const start = now(),
        idleDeadline = start + 90000,
        absoluteDeadline = start + 600000;
      let timer;
      const arm = () => {
        unschedule(timer);
        const remaining = Math.min(absoluteDeadline, Math.max(idleDeadline, this.stageUntil)) - now();
        if (remaining <= 0) {
          finish(false);
          return;
        }
        timer = schedule(arm, Math.ceil(remaining));
        timer?.unref?.();
      };
      const finish = (ready) => {
        if (!listeners.delete(finish)) return;
        this.waiting--;
        this.rearm.delete(arm);
        unschedule(timer);
        response.off('close', cancel);
        resolve(ready);
      };
      const cancel = () => finish(false);
      this.waiting++;
      listeners.add(finish);
      this.rearm.add(arm);
      response.once('close', cancel);
      arm();
    });
  }
  finish(key, ready = true) {
    const listeners = this.pending.get(key);
    if (!listeners) return;
    this.pending.delete(key);
    for (const resolve of listeners) resolve(ready);
  }
  close() {
    for (const key of this.pending.keys()) this.finish(key, false);
  }
}
function unambiguousPath(path) {
  let part = path;
  for (let depth = 0; depth < 5; depth++) {
    if (
      part.startsWith('//') ||
      part.startsWith('/.tracecode') ||
      part.includes('\\') ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(part)
    )
      return false;
    const next = part.replace(/%(?:25|2e|2f|5c)/gi, (s) =>
      String.fromCharCode(parseInt(s.slice(1), 16)),
    );
    if (next === part) return true;
    part = next;
  }
  return false;
}
function allowed(path, service) {
  return (
    path.startsWith('/') &&
    unambiguousPath(path) &&
    service.routes.some((r) => segment(path, r.upstream ?? r.prefix))
  );
}
// The caller can select only a verified endpoint and an allowed path. It cannot
// provide the host or port to dial. A legacy address refers only to a sole service.
export function serviceRequest(target, pathname) {
  const connections = connectionsOf(target);
  let service, path, base;
  if (pathname.startsWith(prefix)) {
    const cut = pathname.indexOf('/', prefix.length);
    if (cut < 0) return { denied: true };
    service = connections.find((s) => s.key === pathname.slice(prefix.length, cut));
    base = pathname.slice(0, cut);
    path = pathname.slice(cut);
  } else if (pathname.startsWith(legacy + '/')) {
    service = connections.length === 1 ? connections[0] : null;
    base = legacy;
    path = pathname.slice(legacy.length);
  } else return null;
  if (!service || !allowed(path, service)) return { denied: true };
  return { service, path, base };
}
export function serviceRedirect(location, forward, query = '') {
  try {
    const anchor = forward.service.routes[0].origin;
    const dest = new URL(location, new URL(forward.path + query, anchor));
    const permitted =
      forward.service.routes.some((r) => r.origin === dest.origin) ||
      (dest.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]', forward.service.service].includes(dest.hostname) &&
        Number(dest.port || 80) === forward.service.internalPort);
    if (!permitted || dest.username || dest.password || !allowed(dest.pathname, forward.service))
      return;
    return forward.base + dest.pathname + dest.search + dest.hash;
  } catch {}
}

// Cookie scope normally follows a host, while every private bridge is presented on
// one preview origin. Preserve browser-enforced name prefixes and isolate peers.
const cookiePrefix = /^(__Host-Http-|__Host-|__Http-|__Secure-)?/i;
const scopedCookie = /^(__Host-Http-|__Host-|__Http-|__Secure-)?TraceCode\.([a-f0-9]{24})\.(.+)$/i;
export function requestCookies(value, key, ambient = true) {
  return value
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const equals = part.indexOf('=');
      if (equals < 1) return [];
      const match = scopedCookie.exec(part.slice(0, equals));
      if (!match) return ambient ? [part] : [];
      return match[2] === key ? [(match[1] ?? '') + match[3] + part.slice(equals)] : [];
    })
    .join('; ');
}
export function serviceCookie(cookie, forward, isolated) {
  const fields = cookie.split(';'),
    equals = fields[0].indexOf('=');
  if (equals < 1) return null;
  const name = fields[0].slice(0, equals).trim();
  const prefix = name.match(cookiePrefix)[0];
  const at = fields.findLastIndex((s, i) => i > 0 && /^\s*path\s*=/i.test(s));
  const cookiePath = at < 0 ? null : fields[at].slice(fields[at].indexOf('=') + 1).trim();
  const hostBound = /^__Host-/i.test(prefix);
  if (
    hostBound &&
    (cookiePath !== '/' ||
      fields.some((s) => /^\s*domain\s*=/i.test(s)) ||
      !fields.some((s) => /^\s*secure\s*$/i.test(s)))
  )
    return null;
  if (isolated)
    fields[0] =
      prefix +
      'TraceCode.' +
      forward.service.key +
      '.' +
      name.slice(prefix.length) +
      fields[0].slice(equals);
  if (hostBound) return fields.join(';');
  const fallback = forward.path.slice(0, forward.path.lastIndexOf('/')) || '/';
  const scope = cookiePath?.startsWith('/') ? cookiePath : fallback;
  return [
    ...fields.filter((s, i) => !i || !/^\s*(?:domain|path)\s*=/i.test(s)),
    ' Path=' + (!isolated && cookiePath === '/' ? '/' : forward.base + scope),
  ].join(';');
}
