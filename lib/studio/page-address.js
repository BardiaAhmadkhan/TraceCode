// This function also runs inside instrumented project pages. Keep it self-contained.
// Only reproducible local view addresses leave the document. An app's own links still
// retain their complete parameters when followed inside the project.
export function pageAddress(raw) {
  if (
    typeof raw !== 'string' ||
    raw.length > 1536 ||
    !raw.startsWith('/') ||
    raw.startsWith('//') ||
    /[\\\u0000-\u001f\u007f]/.test(raw)
  )
    return null;
  const base = 'http://preview.invalid';
  function parts(value) {
    const url = new URL(value, base);
    if (
      url.origin !== base ||
      url.username ||
      url.password ||
      /%(?:2e|2f|5c|25|00)/i.test(url.pathname) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(value.split(/[?#]/)[0])
    )
      return null;
    const segments = url.pathname.split('/').map(decodeURIComponent);
    if (
      segments.some(
        (s) =>
          s.startsWith('.') ||
          (/[@\\\s\u0000-\u001f\u007f]/.test(s) && !/^[\p{L}\p{N} _.-]+$/u.test(s)) ||
          s.length > 80 ||
          /^[A-Za-z0-9_-]{32,}$/.test(s) ||
          /^[a-f0-9]{20,}$/i.test(s),
      )
    )
      return null;
    if (
      segments.some((s) =>
        /^(?:oauth2?|saml|callback|magic-link|verify-email|reset-password|invitation|activate)$/i.test(
          s,
        ),
      ) &&
      (url.search || segments.some((s, i) => i > 1 && s))
    )
      return null;
    if (segments.some((s) => /^(?:\.tracecode|api|graphql|_next|node_modules)$/i.test(s))) return null;
    const seen = new Set();
    for (const [key, val] of url.searchParams) {
      if (
        !/^(?:page|view|tab|screen|step|section|panel|mode|lang)$/i.test(key) ||
        seen.has(key) ||
        !/^(?:[\p{L}][\p{L}\d_-]{0,27}|[0-9]{1,5})$/u.test(val)
      )
        return null;
      seen.add(key);
    }
    return url;
  }
  try {
    const url = parts(raw);
    if (!url) return null;
    if (url.hash) {
      if (/^#!?\//.test(url.hash)) {
        const inside = parts(url.hash.replace(/^#!/, '#').slice(1));
        if (!inside || inside.hash) return null;
      } else if (!/^#[\p{L}][\p{L}\d_.:-]{0,50}$/u.test(decodeURIComponent(url.hash))) return null;
    }
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

export function pageName(address) {
  if (address === '/') return 'Home';
  try {
    const u = new URL(address, 'http://preview.invalid');
    const name = decodeURIComponent(
      u.hash.replace(/^#!?\/?/, '') ||
        [...u.searchParams.values()].at(-1) ||
        u.pathname.replace(/\/$/, '').split('/').pop() ||
        'Home',
    )
      .split('/')
      .pop()
      .replace(/\.html?$/i, '')
      .replace(/[-_]+/g, ' ');
    return name.charAt(0).toLocaleUpperCase() + name.slice(1);
  } catch {
    return address;
  }
}

// A user may enter a project-specific search string. It goes directly to their
// preview and is never promoted into the route catalog or diagnostic history.
export function localPageInput(raw) {
  if (
    typeof raw !== 'string' ||
    raw.length > 1536 ||
    !/^\/(?!\/)/.test(raw) ||
    /[\\\u0000-\u001f\u007f]/.test(raw)
  )
    return null;
  try {
    const u = new URL(raw, 'http://preview.invalid');
    const decoded = decodeURIComponent(u.pathname);
    if (
      u.origin !== 'http://preview.invalid' ||
      decoded.startsWith('//') ||
      decoded.includes('\\') ||
      decoded.split('/').some((s) => s.startsWith('.')) ||
      /%(?:25|2f|5c|00)/i.test(u.pathname)
    )
      return null;
    return u.pathname + u.search + u.hash;
  } catch {
    return null;
  }
}
