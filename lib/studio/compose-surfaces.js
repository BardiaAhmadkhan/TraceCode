import path from 'node:path';
import { createHash } from 'node:crypto';
import { connectionsOf } from './project-endpoints.js';
import { attachmentsOf } from './compose-networks.js';

// Two services may share state through any of these declared channels. Keep the
// entire connected component, even if a dependency has no public port. A lone
// background component has no provable owner and stays in every launch.
function sharesStorage(a, b) {
  if (!a.projection && !b.projection) return !!a.source && a.source === b.source;
  if (!a.projection || !b.projection || (a.readOnly && b.readOnly)) return false;
  return (
    a.source === b.source ||
    !a.source ||
    !b.source ||
    a.source.startsWith(b.source + '/') ||
    b.source.startsWith(a.source + '/')
  );
}
export function startupGroups(services, browserEdges = new Map()) {
  const groups = [];
  function related(a, b) {
    return (
      browserEdges.get(a.name)?.has(b.name) ||
      browserEdges.get(b.name)?.has(a.name) ||
      a.dependencies.includes(b.name) ||
      b.dependencies.includes(a.name) ||
      attachmentsOf(a).some((x) => attachmentsOf(b).some((y) => x.name === y.name)) ||
      a.mounts.some((x) => b.mounts.some((y) => sharesStorage(x, y)))
    );
  }
  for (const service of services) {
    const own = [service];
    for (let i = groups.length - 1; i >= 0; i--)
      if (groups[i].some((other) => related(service, other))) own.push(...groups.splice(i, 1)[0]);
    groups.push(own);
  }
  return groups.map((g) => new Set(g.map((s) => s.name)));
}
const webFrameworks = new Set(['vite', 'next', 'astro', 'nuxt', '@angular/core', 'react-scripts']);
export function imageFrontendOwners(targets) {
  const byDocument = new Map(),
    byDirectory = new Map();
  const add = (map, key, target) => {
    if (!map.has(key)) map.set(key, []);
    if (!map.get(key).includes(target)) map.get(key).push(target);
  };
  for (const t of targets) {
    if (t.blocked || t.linkedPage || t.buildMember || t.buildOutput) continue;
    if (t.adapter !== 'static' && !webFrameworks.has(t.framework)) continue;
    add(byDirectory, t.dir, t);
    if (t.adapter === 'static') add(byDocument, t.entry, t);
    if (t.framework === 'vite') add(byDocument, path.posix.join(t.dir, 'index.html'), t);
    if (t.browserBuild?.entry) add(byDocument, t.browserBuild.entry, t);
  }
  return (service) =>
    service.imageSurface?.source
      ? (byDocument.get(service.imageSurface.source) ?? [])
      : (byDirectory.get(service.context) ?? []);
}
export function composeSurfaces(targets, owners = imageFrontendOwners(targets)) {
  const surfaces = new Map();
  for (const stack of targets) {
    if (
      stack.kind !== 'Compose application' ||
      stack.blocked ||
      stack.composeMember ||
      !stack.composition?.port
    )
      continue;
    const c = stack.composition,
      candidates = [];
    for (const service of c.services) {
      const declared = service.imageSurface;
      const source = owners(service);
      const described = service.httpPorts ?? [];
      let ports = described;
      if (declared?.source || (declared && !described.length)) ports = [declared.port];
      else if (!described.length && source.length && service.ports.length === 1) ports = service.ports;
      for (const port of ports) candidates.push({ service: service.name, port, source });
    }
    const ui = candidates.filter((v) => v.source.length);
    const choices = ui.length ? ui : candidates;
    if (choices.length > 24) {
      stack.blocked =
        'This Compose project has more than 24 declared browser entries. Select a smaller project or define a launch recipe.';
      continue;
    }
    if (choices.length === 1) {
      const [v] = choices;
      c.primary = v.service;
      c.port = stack.port = v.port;
    } else if (choices.length > 1) surfaces.set(stack, choices);
  }
  return surfaces;
}
export function expandComposeSurfaces(targets, surfaces) {
  const additions = [];
  for (const [stack, choices] of surfaces) {
    const c = stack.composition;
    // An external frontend can own several API services. In that case the
    // frontend already supplies the user-facing entry.
    if (
      !choices.some((v) => v.source.length) &&
      targets.some((t) => t !== stack && connectionsOf(t).some((l) => l.id === stack.id))
    )
      continue;
    const browserEdges = new Map();
    for (const view of choices) {
      const used = new Set(
        view.source
          .flatMap((t) => connectionsOf(t))
          .filter((link) => link.id === stack.id)
          .map((link) => link.service),
      );
      browserEdges.set(view.service, used);
    }
    const groups = startupGroups(c.services, browserEdges),
      separable = groups.every((g) => choices.some((v) => g.has(v.service)));
    stack.composeAggregate = true;
    for (const view of choices) {
      const group = groups.find((g) => g.has(view.service));
      const services = separable ? c.services.filter((s) => group.has(s.name)) : c.services;
      const selection = { stack: stack.id, service: view.service, port: view.port };
      const id = createHash('sha256')
        .update(JSON.stringify([stack.id, view.service, view.port]))
        .digest('hex')
        .slice(0, 16);
      const title = view.source.find((t) => t.pageTitle)?.pageTitle ?? view.service;
      const variant = {
        ...stack,
        id,
        title:
          choices.filter((v) => v.service === view.service).length > 1
            ? title + ' · ' + view.port
            : title,
        composeSelection: selection,
        port: view.port,
        composition: {
          ...c,
          services,
          serviceNames: services.map((s) => s.name),
          primary: view.service,
          port: view.port,
          networks: [...new Set(services.flatMap((s) => attachmentsOf(s).map((n) => n.name)))].sort(),
        },
        requirements: stack.requirements.filter((r) => services.some((s) => s.name === r.tool)),
      };
      delete variant.composeAggregate;
      delete variant.companion;
      delete variant.companions;
      const identified = view.source.map((t) => connectionsOf(t)).filter((a) => a.length);
      // Different entry methods for one frontend must agree about its service routes.
      if (
        identified.length &&
        identified.every((a) => JSON.stringify(a) === JSON.stringify(identified[0]))
      ) {
        const links = identified[0]
          .filter(
            (l) =>
              l.id !== stack.id ||
              (l.service !== view.service && services.some((s) => s.name === l.service)),
          )
          .map((l) => (l.id === stack.id ? { ...l, id } : l));
        if (links.length === 1) variant.companion = links[0];
        else if (links.length > 1) variant.companions = links;
      }
      additions.push(variant);
    }
  }
  targets.push(...additions);
}
