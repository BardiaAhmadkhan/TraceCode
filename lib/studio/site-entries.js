import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'parse5';
import { isBundledScript } from './preview-libraries.js';
import { directoryIndexes, isDirectoryIndex, staticRoute } from './static-routes.js';
import ts from 'typescript';
import { plainTypeScript, sourceModule } from './browser-modules.js';
import { dependencyComponents } from '../reasoning/dependency-components.js';

const paths = path.posix;
const html = /\.html?$/i;
const templateFolder = /(?:^|\/)(?:templates?|views?)(?:\/|$)/i;
export const outputFolder =
  /^(?:dist|build|out|wwwroot|www|public|_site|\.output\/public)(?:\/browser)?$/i;
export const supportingFolder = (dir) =>
  dir
    .split('/')
    .some(
      (part, i, segments) =>
        part.startsWith('.') ||
        (!/^(?:apps|packages|projects|sites|services)$/i.test(segments[i - 1] ?? '') &&
          /^(?:tests?|__tests__|examples?|docs?|fixtures|backups?|helper_files|tools|scripts|coverage)$/i.test(
            part,
          )),
    );

const origin = 'http://project.invalid';
function localUrl(href, base) {
  try {
    const url = new URL(href, base);
    if (url.origin !== origin || url.username || url.password) return null;
    const name = decodeURIComponent(url.pathname);
    return name.includes('\\') || name.includes('\0') || name.split('/').includes('..')
      ? null
      : name.slice(1);
  } catch {
    return null;
  }
}
function describe(source) {
  const nodes = [[parse(source), false]],
    links = new Set(),
    assets = [],
    inline = [],
    styles = [];
  let title = '',
    base,
    game = false,
    externalScript = false;
  while (nodes.length) {
    const [node, hiddenAncestor] = nodes.pop();
    const attr = (key) => node.attrs?.find((a) => a.name === key)?.value;
    const decorative = hiddenAncestor || attr('aria-hidden')?.trim().toLowerCase() === 'true';
    if (node.childNodes)
      for (let i = node.childNodes.length - 1; i >= 0; i--)
        nodes.push([node.childNodes[i], decorative]);
    const href = attr('href');
    if (node.tagName === 'title' && !title)
      title = node.childNodes
        .map((n) => n.value ?? '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
    if (
      node.tagName === 'canvas' &&
      !decorative &&
      !/^(none|presentation)$/i.test(attr('role')?.trim() ?? '')
    )
      game = true;
    if (node.tagName === 'base' && href !== undefined && base === undefined) base = href;
    if (
      (node.tagName === 'a' || node.tagName === 'area') &&
      href &&
      !href.startsWith('#') &&
      links.size < 4096
    )
      links.add(href);
    if (node.tagName === 'style') styles.push(node.childNodes.map((n) => n.value ?? '').join(''));
    if (
      node.tagName === 'script' &&
      !attr('src') &&
      ['', 'module', 'application/javascript', 'text/javascript'].includes(
        (attr('type') ?? '').toLowerCase(),
      )
    )
      inline.push(node.childNodes.map((n) => n.value ?? '').join(''));
    if (node.tagName === 'script' && attr('src')) {
      const url = attr('src');
      const bundled = isBundledScript(url, attr('type'), attr('integrity'));
      if (!bundled && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) externalScript = true;
      assets.push({ kind: 'script', url, bundled });
    }
    if (
      node.tagName === 'link' &&
      href &&
      /(?:^|\s)(?:stylesheet|modulepreload)(?:$|\s)/i.test(attr('rel') ?? '')
    )
      assets.push({ kind: /modulepreload/i.test(attr('rel')) ? 'script' : 'style', url: href });
  }
  return { title, base, links, assets, game, externalScript, inline, styles };
}
const virtual = (rel) => new URL('/' + rel.split('/').map(encodeURIComponent).join('/'), origin);
function documentBase(rel, base) {
  try {
    return base ? new URL(base, virtual(rel)) : virtual(rel);
  } catch {
    return null;
  }
}
// Only the conventional status-document path is evidence. Page titles and words
// in application copy cannot establish ownership.
function statusDirectory(file) {
  const resource = isDirectoryIndex(file) ? paths.dirname(file) : file.replace(/\.html?$/i, '');
  return /^[45](?:\d\d|xx)$/i.test(paths.basename(resource)) ? paths.dirname(resource) : null;
}

function classifySiteEntries(pages, targets, files) {
  const indexes = directoryIndexes(pages.keys());
  const ordinaryDirectories = new Set(
    targets
      .filter((t) => t.adapter !== 'static' && !t.blocked && ['web', 'game'].includes(t.view))
      .map((t) => t.dir || '.'),
  );
  for (const name of pages.keys())
    if (statusDirectory(name) === null) ordinaryDirectories.add(paths.dirname(name));

  const nearestIndex = (dir) => {
    for (let scope = dir; ; scope = paths.dirname(scope)) {
      if (indexes.has(scope)) return indexes.get(scope);
      if (scope === '.') return null;
    }
  };
  const homes = new Map();
  const incoming = new Map();
  const edges = [];
  for (const name of pages.keys()) homes.set(name, nearestIndex(paths.dirname(name)));
  for (const [name, { t, details }] of pages) {
    const statusDir = statusDirectory(name);
    if (statusDir !== null) {
      const owner = nearestIndex(statusDir);
      const errorFolder = /^(?:errors?|error-pages)$/i.test(paths.basename(statusDir));
      if (
        ordinaryDirectories.has(statusDir) ||
        (errorFolder && ordinaryDirectories.has(paths.dirname(statusDir))) ||
        (owner && statusDirectory(owner) === null)
      ) {
        t.linkedPage = true;
        if (owner && owner !== name) edges.push({ from: owner, to: name });
        continue;
      }
    }
    const home = homes.get(name);
    const root = home ? pages.get(home).t.dir : t.dir;
    // An alternate spelling or extension is available by its own URL.
    if (home && home !== name && isDirectoryIndex(name)) edges.push({ from: home, to: name });
    const base = documentBase(paths.relative(root || '.', name), details.base);
    if (!base) continue;
    const destinations = new Set();
    for (const link of details.links) {
      const ref = localUrl(link, base);
      const dest = ref === null ? null : staticRoute(files, indexes, root, ref)?.file;
      if (!pages.has(dest) || dest === name || destinations.has(dest)) continue;
      destinations.add(dest);
      if (home && homes.get(dest) === home) {
        if (!incoming.has(dest)) incoming.set(dest, []);
        incoming.get(dest).push(name);
        if (dest === home) continue;
      } else if (homes.get(dest) === dest) {
        // A parent can link into a nested route. Another site's return link
        // cannot establish ownership of a sibling or ancestor application.
        const sub = paths.relative(root || '.', pages.get(dest).t.dir || '.');
        if (!sub || sub === '..' || sub.startsWith('../')) continue;
      }
      edges.push({ from: name, to: dest });
    }
  }
  // A receipt may link through a confirmation on its way home. Reverse-walk
  // within each directory's domain once, without relying on localized link text.
  for (const home of indexes.values()) {
    const seen = new Set([home]),
      pending = [home];
    while (pending.length) {
      for (const page of incoming.get(pending.pop()) ?? []) {
        if (seen.has(page)) continue;
        seen.add(page);
        pending.push(page);
        edges.push({ from: home, to: page });
      }
    }
  }

  const graph = dependencyComponents([...pages.keys()], edges);
  // A uniquely owned document can open at its real URL inside the owning site.
  // Shared destinations keep their own mount when there is no single owner.
  const landings = new Map();
  for (const i of graph.order.toReversed()) {
    const members = graph.parts[i];
    const priority = (name) => (homes.get(name) === name ? 0 : isDirectoryIndex(name) ? 1 : 2);
    const first = members.toSorted(
      (a, b) =>
        priority(a) - priority(b) ||
        a.split('/').length - b.split('/').length ||
        Number(!pages.get(a).details.title) - Number(!pages.get(b).details.title) ||
        a.localeCompare(b, 'en'),
    )[0];
    const owners = graph.dependents[i];
    const sources = new Set([...owners].map((id) => landings.get(id)));
    const landing = !owners.size ? first : sources.size === 1 ? [...sources][0] : null;
    landings.set(i, landing);
    const mount = landing == null ? null : pages.get(landing).t.dir;
    for (const name of members) {
      const t = pages.get(name).t;
      if (owners.size || name !== first) t.linkedPage = true;
      if (
        t.linkedPage &&
        landing !== name &&
        mount != null &&
        (!mount || t.dir === mount || t.dir.startsWith(mount + '/'))
      )
        t.siteHome = landing;
    }
  }
}

export async function discoverSites({ snapshot, targets, target, read, prefix }) {
  const names = [...snapshot.files.keys()].filter(
    (name) => html.test(name) && !templateFolder.test(paths.dirname(name)),
  );
  const activePackages = new Set(
    targets
      .filter(
        (t) => paths.basename(t.entry) === 'package.json' && !['tooling', 'library'].includes(t.role),
      )
      .map((t) => t.dir),
  );
  const pages = new Map(),
    visible = names.filter(
      (name) => !supportingFolder(paths.dirname(name) === '.' ? '' : paths.dirname(name)),
    );
  // Never build an unbounded DOM for an entire directory of generated reports.
  let remaining = 32 * 1024 * 1024;
  for (const name of names.toSorted(
    (a, b) => Number(!isDirectoryIndex(a)) - Number(!isDirectoryIndex(b)) || a.localeCompare(b, 'en'),
  )) {
    const dir = paths.dirname(name) === '.' ? '' : paths.dirname(name);
    if (
      activePackages.has(dir) ||
      (visible.length && supportingFolder(dir) && !/(?:^|\/)\.output\/public(?:\/|$)/.test(dir))
    )
      continue;
    const size = snapshot.files.get(name).size;
    const complete = size <= 2 * 1024 * 1024 && size <= remaining;
    const source = complete ? await read(name) : remaining > 0 ? await prefix(name) : '';
    remaining = Math.max(0, remaining - Buffer.byteLength(source));
    const details = describe(source);
    const game =
      details.game ||
      details.assets.some(
        ({ kind, url }) =>
          kind === 'script' &&
          /(?:^|\/)(?:unityloader|godot)(?:[.-][\w.-]+)?\.m?js(?:[?#]|$)/i.test(url),
      ) ||
      details.inline.some((code) =>
        /\b(?:createUnityInstance\s*\(|UnityLoader\s*\.\s*instantiate\s*\(|GODOT_CONFIG\b|engine\s*\.\s*startGame\s*\()/.test(
          code,
        ),
      );
    const t = target(dir, paths.basename(name), game ? 'Browser game' : 'Static website', {
      adapter: 'static',
      view: game ? 'game' : 'web',
      requirements: [{ tool: 'Browser', value: 'HTML / browser runtime', file: name }],
      ...(details.title && { pageTitle: details.title }),
      ...(!details.title &&
        !isDirectoryIndex(name) && {
          title: paths
            .basename(name)
            .replace(/\.html?$/i, '')
            .replace(/[-_]+/g, ' '),
        }),
    });
    pages.set(name, { t, details, complete });
  }
  classifySiteEntries(pages, targets, snapshot.files);
  return pages;
}

// Resolve static browser dependencies in the same URL space the preview will serve.
// Never import the project's modules, evaluate its configuration or consult host packages.
async function browserAssets(snapshot, read, dir, name, details, sourceMode) {
  const base = documentBase(paths.basename(name), details.base);
  if (!base || base.origin !== origin || details.externalScript) return null;
  const pending = [],
    seen = new Set(),
    direct = new Set([name]);
  let bytes = 0;
  function add(url, kind, from, isDirect = false) {
    if (kind === 'resource' && /^(?:data:|#)/i.test(url)) return true;
    if (kind !== 'script' && /^(?:https?:)?\/\//i.test(url)) return true;
    const relative = localUrl(url, from);
    if (!relative || relative.split('/').some((p) => p.startsWith('.'))) return false;
    const file = paths.join(dir, relative),
      size = snapshot.files.get(file)?.size;
    if (
      !size ||
      (kind === 'script' && !(sourceMode ? /\.(?:m?js|ts)$/i : /\.m?js$/i).test(file)) ||
      (kind === 'style' && !/\.css$/i.test(file))
    )
      return false;
    if (isDirect) direct.add(file);
    if (!seen.has(file)) {
      seen.add(file);
      if (kind !== 'resource') pending.push({ relative, file, kind, size });
    }
    return seen.size <= 4096;
  }
  function script(text, from, embedded = false) {
    if (sourceMode) {
      const name = decodeURIComponent(from.pathname).slice(1);
      const source = /\.ts$/i.test(name) ? plainTypeScript(text, name) : text;
      if (source === null) return false;
      const compiled = sourceModule(source, name, dir, snapshot.files);
      return (
        !!compiled &&
        (!embedded || compiled.source === source) &&
        compiled.dependencies.every((dep) => add(dep.url, dep.kind, from))
      );
    }
    const imports = ts.preProcessFile(text, true, false).importedFiles;
    for (const { fileName } of imports)
      if (!/^(?:\.{1,2}\/|\/(?!\/))/.test(fileName) || !add(fileName, 'script', from)) return false;
    // Bundled browser libraries sometimes probe an optional CommonJS module inside
    // try/catch. It is not a browser import. An unguarded require still rules out this route.
    if (!sourceMode && /\brequire\s*\(/.test(text)) {
      const pos = new Set(imports.map((i) => i.pos));
      const extra = ts.preProcessFile(text, true, true).importedFiles.filter((i) => !pos.has(i.pos));
      if (extra.length) {
        const ast = ts.createSourceFile(
          'bundle.js',
          text,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.JS,
        );
        if (ast.parseDiagnostics.length) return false;
        for (const spec of extra) {
          let current = ast;
          for (;;) {
            const child = ts.forEachChild(current, (n) =>
              n.pos <= spec.pos && n.end > spec.pos ? n : undefined,
            );
            if (!child) break;
            current = child;
          }
          let call = current.parent;
          if (
            !call ||
            !ts.isCallExpression(call) ||
            !ts.isIdentifier(call.expression) ||
            call.expression.text !== 'require'
          )
            return false;
          let guarded = false;
          for (let n = call; n.parent && !ts.isFunctionLike(n); n = n.parent) {
            if (
              ts.isTryStatement(n.parent) &&
              n === n.parent.tryBlock &&
              n.parent.catchClause?.block.statements.length === 0
            ) {
              guarded = true;
              break;
            }
          }
          if (!guarded) return false;
        }
      }
    }
    return true;
  }
  function css(text, from) {
    if (sourceMode && /@(?:tailwind|apply|use|forward)\b/i.test(text)) return false;
    for (const m of text.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/gi))
      if (!add(m[1], 'style', from)) return false;
    for (const m of text.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^()\s]+))\s*\)/gi))
      if (!add(m[1] ?? m[2] ?? m[3], 'resource', from)) return false;
    return true;
  }
  for (const { kind, url, bundled } of details.assets)
    if (!bundled && !add(url, kind, base, true)) return null;
  for (const text of details.inline) if (!script(text, base, true)) return null;
  for (const text of details.styles) if (!css(text, base)) return null;
  while (pending.length) {
    const { relative, file, kind, size } = pending.pop();
    bytes += size;
    if (size > 2 * 1024 * 1024 || bytes > 16 * 1024 * 1024) return null;
    const text = await read(file),
      from = virtual(relative);
    if (!(kind === 'script' ? script(text, from) : css(text, from))) return null;
  }
  return { direct: [...direct], files: [name, ...seen], assets: seen.size };
}
export async function pageScripts(snapshot, page, read) {
  if (!page) return { inline: [], files: [] };
  const { t, details } = page;
  const graph = await browserAssets(snapshot, read, t.dir, t.entry, details, false);
  if (graph) return { inline: details.inline, files: graph.files.filter((f) => /\.m?js$/i.test(f)) };
  const base = documentBase(paths.basename(t.entry), details.base);
  const files = base
    ? details.assets
        .filter((a) => a.kind === 'script')
        .flatMap((a) => {
          const relative = localUrl(a.url, base);
          const file = relative && paths.join(t.dir, relative);
          return file && snapshot.files.has(file) && /\.m?js$/i.test(file) ? [file] : [];
        })
    : [];
  return { inline: details.inline, files };
}
// The snapshot stamp is from the opened file, before copying into the sandbox.
function modified(snapshot, file) {
  const value = snapshot.captureStamps?.get(file)?.split('|')[5];
  return value && /^\d+$/.test(value) ? BigInt(value) : null;
}
export async function browserBuild(snapshot, owner, pages, targets, read, historicalReceipt) {
  if (!owner.framework || owner.adapter !== 'oci' || owner.view !== 'web') return;
  const candidates = [];
  for (const [name, page] of pages) {
    const rel = paths.relative(owner.dir || '.', page.t.dir || '.');
    if (!outputFolder.test(rel) || !isDirectoryIndex(name)) continue;
    page.t.buildOutput = true;
    const { details, complete } = page;
    if (!complete || !details.assets.some((a) => a.kind === 'script')) continue;
    const graph = await browserAssets(snapshot, read, page.t.dir, name, details, false);
    if (!graph) continue;
    let valid = true;
    const dates = graph.direct.map((file) => modified(snapshot, file));
    if (!historicalReceipt && dates.some((x) => x === null)) continue;
    const built = historicalReceipt ? null : dates.reduce((a, b) => (a < b ? a : b));
    const receipt = createHash('sha256'),
      output = createHash('sha256');
    for (const file of graph.files.toSorted())
      output.update(file + '\0' + snapshot.files.get(file).hash + '\0');
    const outputHash = output.digest('hex');
    receipt.update(outputHash + '\0');
    const childRoots = new Set(
      targets
        .filter(
          (t) =>
            t.adapter !== 'static' &&
            t.dir !== owner.dir &&
            t.dir.startsWith(owner.dir ? owner.dir + '/' : '') &&
            (t.framework || t.composition || /(?:^|\/)package\.json$/.test(t.entry)),
        )
        .map((t) => t.dir),
    );
    for (const file of [...snapshot.files.keys()].sort()) {
      const relative = paths.relative((owner.installDir ?? owner.dir) || '.', file);
      if (
        relative.startsWith('../') ||
        !/(?:\.(?:[cm]?[jt]sx?|css|scss|sass|less|vue|svelte|astro|html?|json|lock|yaml|yml)|^\.browserslistrc)$/i.test(
          relative,
        )
      )
        continue;
      const parts = relative.split('/');
      parts.pop();
      if (file.startsWith(page.t.dir + '/') || supportingFolder(parts.join('/'))) continue;
      let dir = paths.dirname(file),
        other = false;
      while (dir !== '.' && dir !== owner.dir) {
        if (childRoots.has(dir)) {
          other = true;
          break;
        }
        dir = paths.dirname(dir);
      }
      if (!other) {
        const stamp = modified(snapshot, file);
        if (!historicalReceipt && (stamp === null || stamp > built)) {
          valid = false;
          break;
        }
        receipt.update(file + '\0' + snapshot.files.get(file).hash + '\0');
      }
    }
    const fingerprint = receipt.digest('hex');
    if (valid && (!historicalReceipt || historicalReceipt === fingerprint))
      candidates.push({
        kind: 'build',
        dir: page.t.dir,
        entry: name,
        assets: graph.assets,
        outputHash,
        receipt: fingerprint,
      });
  }
  const entry = paths.join(owner.dir, 'index.html');
  const meta = snapshot.files.get(entry);
  if (
    meta?.size &&
    meta.size <= 2 * 1024 * 1024 &&
    ['vite', 'react-scripts', '@angular/core'].includes(owner.framework)
  ) {
    const html = await read(entry);
    if (!/%[A-Z][A-Z0-9_]*%|<%|\{\{/.test(html)) {
      const details = describe(html);
      if (details.assets.some((a) => a.kind === 'script') || details.inline.some((s) => s.trim())) {
        const source = await browserAssets(snapshot, read, owner.dir, entry, details, true);
        if (source)
          return { kind: 'source', moduleSource: true, dir: owner.dir, entry, assets: source.assets };
      }
    }
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}
