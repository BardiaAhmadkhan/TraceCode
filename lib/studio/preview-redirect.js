import { publicRoutes } from './project-endpoints.js';

export function previewRedirect(value, current, session) {
  let dest;
  try {
    dest = new URL(value, current);
  } catch {
    return;
  }
  if (
    !['http:', 'https:'].includes(dest.protocol) ||
    dest.username ||
    dest.password ||
    dest.pathname.startsWith('//') ||
    /[\\\r\n]/.test(dest.pathname)
  )
    return;
  const tail = dest.search + dest.hash;
  if (dest.origin === current.origin) return dest.pathname + tail;
  const routes = publicRoutes(session.target).filter(
    (r) =>
      !r.relative &&
      r.origin === dest.origin &&
      (!r.prefix || dest.pathname === r.prefix || dest.pathname.startsWith(r.prefix + '/')),
  );
  if (routes.length) {
    const length = Math.max(...routes.map((r) => r.prefix.length));
    const hits = new Set(
      routes
        .filter((r) => r.prefix.length === length)
        .map((r) => {
          const route = (r.upstream ?? r.prefix) + dest.pathname.slice(length) || '/';
          return route.startsWith('/') && !route.startsWith('//') && !route.startsWith('/.tracecode')
            ? '/.tracecode/services/' + r.key + route
            : null;
        }),
    );
    if (hits.size === 1 && !hits.has(null)) return [...hits][0] + tail;
    return;
  }
  // The production bridge normalizes its own origin. An adapter can also
  // provide an explicit primary port; a different loopback port is another service.
  const port = session.target.composition?.port ?? session.target.port;
  if (
    dest.protocol === 'http:' &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(dest.hostname) &&
    Number(dest.port || 80) === Number(port)
  )
    return dest.pathname + tail;
}
