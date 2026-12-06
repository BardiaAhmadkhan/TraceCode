import { imageFrontendOwners } from './compose-surfaces.js';
import path from 'node:path';
import ts from 'typescript';
import { supportingFolder, outputFolder, pageScripts } from './site-entries.js';

import { importedSource } from './address-values.js';
import { clientBindings } from './client-endpoints.js';
import { endpointKey, connectionsOf } from './project-endpoints.js';
const posix = path.posix;
const frontFrameworks = new Set(['vite', 'next', 'astro', 'nuxt', '@angular/core', 'react-scripts']);
const relativeTo = (root, file) => !root || file === root || file.startsWith(root + '/');
const ext = /\.[cm]?[jt]sx?$/i;
function catalog(targets) {
  const usable = targets.filter(
    (t) => !t.blocked && !t.composeMember && !t.buildMember && !supportingFolder(t.sourceDir ?? t.dir),
  );
  const stacks = usable.filter((t) => t.kind === 'Compose application' && t.composition?.port);
  const managed = new Set(
    stacks.flatMap((t) =>
      t.composition.services.filter((s) => s.context != null).map((s) => s.context),
    ),
  );
  const wrappers = new Set(
    usable.filter((t) => ['Container image', 'Custom runtime'].includes(t.kind)).map((t) => t.dir),
  );
  const endpoints = new Map();
  function add(target, service, published, internal, listener) {
    if (!Number.isInteger(published) || !Number.isInteger(internal) || internal === 4318) return;
    const row = { target, service, internal, published, listener };
    if (!endpoints.has(published)) endpoints.set(published, []);
    const list = endpoints.get(published);
    if (!list.some((e) => e.target === target && e.service === service && e.internal === internal))
      list.push(row);
  }
  for (const t of usable) {
    if (t.kind === 'Compose application') {
      for (const svc of t.composition?.services ?? [])
        for (const mapping of svc.published ?? [])
          add(t, svc.name, mapping.port, mapping.target, {
            source: mapping.source ?? t.entry,
            ...(mapping.line && { line: mapping.line }),
            kind: 'Published service port',
            port: mapping.port,
          });
    } else if (
      t.view === 'web' &&
      !frontFrameworks.has(t.framework) &&
      !managed.has(t.dir) &&
      (['Container image', 'Custom runtime'].includes(t.kind) || !wrappers.has(t.dir))
    ) {
      for (const proof of t.httpListeners ?? [])
        add(
          t,
          t.composition?.primary ?? t.title ?? t.kind,
          proof.port,
          t.composition ? proof.port : t.port,
          proof,
        );
    }
  }
  return { endpoints, stacks };
}
async function clientSources(snapshot, app, read, pages, allScripts, otherDirs) {
  const inlineMap = new Map(),
    files = new Map();
  const doc =
    app.adapter === 'static' ? await pageScripts(snapshot, pages?.get(app.entry), read) : null;
  const priority = (f) =>
    /(?:config|api|service|client|^main\.|^index\.)/i.test(posix.basename(f)) ? 0 : 1;
  const owned = (file) => {
    const rel = posix.relative(app.dir || '.', file);
    if (rel.startsWith('../')) return false;
    const dir = posix.dirname(rel);
    if (
      dir !== '.' &&
      (supportingFolder(dir) || dir.split('/').some((part) => outputFolder.test(part)))
    )
      return false;
    for (let at = posix.dirname(file); at !== '.' && at !== app.dir; at = posix.dirname(at))
      if (otherDirs.has(at)) return false;
    return true;
  };
  const seeds = doc
    ? doc.files
    : allScripts.filter(owned).sort((a, b) => priority(a) - priority(b) || a.localeCompare(b, 'en'));
  let bytes = 0;
  const seen = new Set();
  async function include(from) {
    const pending = [from];
    while (pending.length && files.size < 384) {
      const name = pending.pop();
      if (seen.has(name)) continue;
      seen.add(name);
      const size = snapshot.files.get(name)?.size;
      if (!Number.isSafeInteger(size) || size > 1024 * 1024 || bytes + size > 8 * 1024 * 1024) continue;
      bytes += size;
      const source = await read(name);
      files.set(name, source);
      if (/\b(?:import|export|require)\b/.test(source)) {
        for (const spec of ts.preProcessFile(source, true, true).importedFiles) {
          const dependency = importedSource(name, spec.fileName, (f) => snapshot.files.has(f));
          if (dependency && !seen.has(dependency)) pending.push(dependency);
        }
      }
    }
  }
  for (const [i, text] of (doc?.inline ?? []).entries()) {
    if (files.size >= 384 || bytes + Buffer.byteLength(text) > 8 * 1024 * 1024) break;
    const name = app.entry + '.inline-' + i + '.js';
    if (snapshot.files.has(name)) continue;
    files.set(name, text);
    inlineMap.set(name, app.entry);
    bytes += Buffer.byteLength(text);
    for (const spec of ts.preProcessFile(text, true, false).importedFiles) {
      const dep = importedSource(app.entry, spec.fileName, (f) => snapshot.files.has(f));
      if (dep) await include(dep);
    }
  }
  for (const seed of seeds) {
    if (files.size >= 384 || bytes >= 8 * 1024 * 1024) break;
    await include(seed);
  }
  return clientBindings(files, inlineMap);
}
function assign(target, connections) {
  if (connections.length === 1) target.companion = connections[0];
  else if (connections.length > 1) target.companions = connections;
}
export async function connectServices(
  snapshot,
  targets,
  read,
  pages,
  imageOwners = imageFrontendOwners(targets),
) {
  const { endpoints, stacks } = catalog(targets);
  if (!endpoints.size) return;
  const allScripts = [...snapshot.files.keys()].filter((f) => ext.test(f));
  const interfaces = targets.filter(
    (t) =>
      !t.blocked &&
      ((t.adapter === 'static' && !t.linkedPage && !t.buildOutput) ||
        (t.adapter === 'oci' && t.view === 'web' && frontFrameworks.has(t.framework))),
  );
  const roots = new Set(
    targets
      .filter((t) => t.adapter !== 'source' && t.adapter !== 'static' && t.view !== 'database')
      .map((t) => t.dir),
  );
  const contained = new Map();
  for (const app of interfaces) {
    const owners = stacks.filter((s) =>
      s.composition.services.some((v) => imageOwners(v).includes(app)),
    );
    const bindings = await clientSources(snapshot, app, read, pages, allScripts, roots);
    const routes = new Map(),
      ambiguous = new Set();
    for (const binding of bindings) {
      const available = (endpoints.get(binding.port) ?? []).filter(
        (e) =>
          e.target !== app &&
          !(
            owners.includes(e.target) &&
            e.target.composition.services.some(
              (s) => imageOwners(s).includes(app) && s.name === e.service,
            )
          ),
      );
      let scope = app.dir,
        matches;
      for (;;) {
        matches = available.filter((e) => relativeTo(scope, e.target.dir));
        if (matches.length || !scope) break;
        scope = posix.dirname(scope);
        if (scope === '.') scope = '';
      }
      if (matches.length !== 1) {
        if (matches.length > 1) ambiguous.add(binding.port);
        continue;
      }
      const e = matches[0],
        key = endpointKey(e.target.id, e.service, e.internal);
      if (!routes.has(key))
        routes.set(key, {
          key,
          id: e.target.id,
          entry: e.target.entry,
          service: e.service,
          internalPort: e.internal,
          listener: e.listener,
          routes: new Map(),
        });
      const row = routes.get(key);
      const signature = JSON.stringify([
        binding.origin,
        binding.prefix,
        binding.relative,
        binding.upstream ?? binding.prefix,
      ]);
      const prev = row.routes.get(signature);
      if (prev || row.routes.size < 24) {
        if (!prev || (binding.definitions?.length ?? 0) > (prev.definitions?.length ?? 0))
          row.routes.set(signature, binding);
      }
    }
    const connections = [...routes.values()].map((row) => ({
      ...row,
      routes: [...row.routes.values()],
    }));
    if (ambiguous.size)
      app.notes?.push(
        'Several services declare the same requested port (' +
          [...ambiguous].sort((a, b) => a - b).join(', ') +
          '). Their connections remain unassigned.',
      );
    const runtimeIds = new Set(connections.map((c) => c.id));
    const workloads = targets
      .filter((t) => runtimeIds.has(t.id))
      .reduce((n, t) => n + (t.composition?.services.length ?? 1), 0);
    if (workloads > 12 || connections.length > 24) {
      app.notes?.push(
        'The connected services exceed the automatic launch budget of 12 processes or 24 HTTP endpoints. Select a smaller project folder.',
      );
      continue;
    }
    assign(app, connections);
    // When Compose builds the selected frontend itself, use the same service graph in
    // its actual launch; its own services will share that one Compose instance.
    if (owners.length === 1 && connections.length) {
      const owner = owners[0];
      if (!contained.has(owner)) contained.set(owner, []);
      contained.get(owner).push(app);
    }
  }
  for (const [owner, apps] of contained) if (apps.length === 1) assign(owner, connectionsOf(apps[0]));
}
