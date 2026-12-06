import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pageAddress, pageName } from './page-address.js';
import { isDirectoryIndex, directoryIndexes } from './static-routes.js';
import { sitemapPages } from './sitemap-pages.js';
import { serverDocumentPages } from './server-pages.js';
import { registeredPages } from './router-pages.js';
import { supportingFolder } from './site-entries.js';

const posix = path.posix;
const inside = (file, dir) => !dir || file.startsWith(dir + '/');
const local = (file, dir) => (dir ? file.slice(dir.length + 1) : file);
const templateSegment = /^(?:\[[^/]+\]|:[A-Za-z_][\w-]*|\*)$/;
export function conventionRoute(relative, deps) {
  let match, segments;
  if (
    deps.has('next') &&
    (match = /^(?:src\/)?app\/(.*?)page\.(?:jsx?|tsx?)$/.exec(relative)) &&
    (!match[1] || match[1].endsWith('/'))
  ) {
    segments = match[1].split('/').filter(Boolean);
    if (segments.some((s) => s.startsWith('@') || s.startsWith('_') || /^\(\.{1,3}\)/.test(s)))
      return null;
    segments = segments.filter((s) => !/^\([^/]+\)$/.test(s));
  } else if (
    deps.has('@sveltejs/kit') &&
    (match = /^src\/routes\/(.*?)\+page(?:@[\w-]*)?\.svelte$/.exec(relative)) &&
    (!match[1] || match[1].endsWith('/'))
  ) {
    segments = match[1].split('/').filter((s) => s && !/^\([^/]+\)$/.test(s));
  } else if (deps.has('next') && (match = /^(?:src\/)?pages\/(.+)\.(?:jsx?|tsx?)$/.exec(relative))) {
    segments = match[1].split('/');
    if (segments[0] === 'api' || segments.some((s) => s.startsWith('_')) || match[1].endsWith('.d'))
      return null;
    if (segments.at(-1) === 'index') segments.pop();
  } else if (deps.has('nuxt') && (match = /^(?:app\/|src\/)?pages\/(.+)\.vue$/.exec(relative))) {
    segments = match[1].split('/').filter((s) => !/^\([^/]+\)$/.test(s));
    if (segments.at(-1) === 'index') segments.pop();
  } else return null;
  const route = '/' + segments.join('/');
  if (segments.some((s) => s.startsWith('.') || s.includes('\\') || s.startsWith('+'))) return null;
  const pattern = segments.some((s) => templateSegment.test(s) || s.includes('[') || s.includes(']'));
  return pattern ? { path: route, pattern: true } : pageAddress(route) ? { path: route } : null;
}

export async function projectPages(project, run) {
  const t = run.target,
    files = project.snapshot.files;
  const surface = run.browserSurface ?? (t.adapter === 'static' ? t : null);
  const entries = new Map();
  const roots = new Set(
    (project.targets ?? [])
      .filter(
        (x) =>
          x.id !== t.id && x.dir && project.launchChoices?.includes(x.id) && x.siteHome !== t.entry,
      )
      .map((x) => x.dir),
  );
  function owns(file) {
    let d = posix.dirname(file);
    while (d !== '.' && d !== '/' && d !== (t.dir || '.')) {
      if (roots.has(d) || files.has(posix.join(d, 'package.json'))) return false;
      d = posix.dirname(d);
    }
    return true;
  }
  const add = (route, file, label, pattern = false, line) => {
    if (!entries.has(route))
      entries.set(route, {
        path: route,
        file,
        label: label || pageName(route),
        ...(pattern && { pattern: true }),
        ...(line && { line }),
      });
  };
  if (surface) {
    const home = surface.siteHome || surface.entry,
      dir = surface.siteHome ? posix.dirname(home) : surface.dir;
    const mount = dir === '.' ? '' : dir || '';
    const targets = project.targets ?? [];
    const titles = new Map(
      targets.filter((x) => x.adapter === 'static').map((x) => [x.entry, x.pageTitle]),
    );
    const otherRoots = new Set(
      targets
        .filter(
          (other) =>
            other.dir &&
            other.dir !== mount &&
            inside(other.dir, mount) &&
            project.launchChoices?.includes(other.id) &&
            other.entry !== home &&
            other.siteHome !== home,
        )
        .map((other) => other.dir),
    );
    const indexes = directoryIndexes(files.keys());
    for (const file of files.keys()) {
      if (!inside(file, mount) || !owns(file) || !/\.html?$/i.test(file)) continue;
      const rel = local(file, mount),
        folder = posix.dirname(rel);
      if (
        supportingFolder(folder === '.' ? '' : folder) ||
        /(^|\/)(?:templates?|views?|node_modules)(\/|$)/i.test(folder)
      )
        continue;
      let ancestor = posix.dirname(file),
        outside = false;
      while (ancestor !== '.' && ancestor !== mount && ancestor !== '/') {
        if (otherRoots.has(ancestor)) {
          outside = true;
          break;
        }
        ancestor = posix.dirname(ancestor);
      }
      if (outside) continue;
      const route =
        file === home
          ? '/'
          : isDirectoryIndex(file) && indexes.get(posix.dirname(file)) === file
            ? '/' + (folder === '.' ? '' : folder.split('/').map(encodeURIComponent).join('/') + '/')
            : '/' + rel.split('/').map(encodeURIComponent).join('/');
      if (pageAddress(route)) add(route, file, titles.get(file));
    }
  }
  const dir = t.dir || '',
    manifest = posix.join(dir, 'package.json');
  let deps;
  if (files.has(manifest) && files.get(manifest).size <= 512 * 1024) {
    try {
      const j = JSON.parse(await readFile(path.join(project.snapshot.root, manifest), 'utf8'));
      deps = new Set([...Object.keys(j.dependencies ?? {}), ...Object.keys(j.devDependencies ?? {})]);
    } catch {}
    if (deps?.size)
      for (const file of files.keys()) {
        if (!inside(file, dir) || !owns(file)) continue;
        const route = conventionRoute(local(file, dir), deps);
        if (route) add(route.path, file, undefined, route.pattern);
      }
    if (deps)
      for (const row of await registeredPages(project.snapshot, dir, deps, owns))
        if (row.pattern || pageAddress(row.path))
          add(row.path, row.file, undefined, row.pattern, row.line);
  }
  if (!surface)
    for (const row of await serverDocumentPages(project.snapshot, dir, deps, owns))
      add(row.path, row.file, undefined, row.pattern, row.line);
  const webRoot = surface?.siteHome ? posix.dirname(surface.siteHome) : (surface?.dir ?? dir);
  for (const mount of new Set([
    webRoot || '',
    ...(!surface
      ? [posix.join(dir, 'public'), posix.join(dir, 'static'), posix.join(dir, 'wwwroot')]
      : []),
  ]))
    for (const row of await sitemapPages(project.snapshot, mount)) add(row.path, row.file);
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

// Return a reference to project-authored setup instructions. Do not extract
// accounts, values from environment files, or even the body of the instructions.
export async function projectEntryGuide(project, run) {
  const dir = run.target.dir || '',
    files = project.snapshot.files;
  const options = [...files.keys()]
    .filter(
      (f) =>
        inside(f, dir) &&
        /^(?:README(?:\.[\w-]+)?\.md|(?:docs\/)?(?:authentication|auth|sign-in|onboarding|getting-started|local-development|development|setup)\.md)$/i.test(
          local(f, dir),
        ),
    )
    .sort((a, b) => Number(/readme/i.test(a)) - Number(/readme/i.test(b)) || a.localeCompare(b, 'en'));
  let fallback;
  for (const file of options.slice(0, 12)) {
    const meta = files.get(file);
    if (meta.size > 192 * 1024) continue;
    if (/\/README(?:\.[\w-]+)?\.md$/i.test('/' + file)) fallback ??= { file, line: 1 };
    const lines = (await readFile(path.join(project.snapshot.root, file), 'utf8')).split(/\r?\n/);
    const line = lines.findIndex((l) =>
      /^#{1,5}\s+.{0,90}(?:sign[ -]?(?:in|up)|authenticat|local (?:account|login)|test account|onboarding|demo (?:access|account)|development login)/i.test(
        l,
      ),
    );
    if (line >= 0) return { file, line: line + 1 };
    if (/(?:^|\/)(?:auth(?:entication)?|sign-in|onboarding)\.md$/i.test(file)) return { file, line: 1 };
  }
  return fallback ?? null;
}
