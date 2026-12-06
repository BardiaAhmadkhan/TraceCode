// Canonical, versioned public package coordinates. The host and the guest use
// this same parser. No query, credentials, implicit version or arbitrary origin.
export function publicPackage(value) {
  if (typeof value !== 'string' || value.length > 1024) return null;
  const s = value.trim();
  if (!/^(?:https:)?\/\//i.test(s) || /[?\\%\s]/.test(s) || /\/(?:\.{1,2})(?:\/|$)/.test(s))
    return null;
  let u;
  try {
    u = new URL(s.startsWith('//') ? 'https:' + s : s);
  } catch {
    return null;
  }
  if (u.username || u.password || u.port || u.protocol !== 'https:') return null;
  let family, name, version, file, defaultProvider;
  const component = '[a-z0-9][a-z0-9._-]{0,80}';
  if (u.hostname === 'cdnjs.cloudflare.com') {
    const m = /^\/ajax\/libs\/([a-z0-9][a-z0-9._-]{0,80})\/([^/]+)\/(.*)$/i.exec(u.pathname);
    if (!m) return null;
    [, name, version, file] = m;
    family = 'cdnjs';
    if (!/^(?:r\d{1,5}|v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)$/.test(version)) return null;
  } else {
    if (!['cdn.jsdelivr.net', 'unpkg.com'].includes(u.hostname)) return null;
    if (u.hostname === 'cdn.jsdelivr.net' && !u.pathname.startsWith('/npm/')) return null;
    const route = u.hostname === 'unpkg.com' ? u.pathname.slice(1) : u.pathname.slice(5);
    const m = new RegExp(
      '^((?:@' +
        component +
        '/)?' +
        component +
        ')@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?)(?:/(.*))?$',
    ).exec(route);
    if (!m) return null;
    [, name, version, file] = m;
    family = 'npm';
    if (file === undefined) {
      defaultProvider = u.hostname === 'unpkg.com' ? 'unpkg' : 'jsdelivr';
      file = '';
    }
  }
  if (
    version.length > 64 ||
    file.length > 440 ||
    !file
      .split('/')
      .every(
        (part, i, all) =>
          (!part && i === all.length - 1) || /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]{0,150}$/.test(part),
      )
  )
    return null;
  const key = family + '/' + name + '@' + version,
    path =
      '/.tracecode/packages/' +
      key +
      '/' +
      (defaultProvider ? '$entry-' + defaultProvider + '.js' : file);
  return { family, name, version, key, file, path, defaultProvider };
}
