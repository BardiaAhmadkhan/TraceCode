import { imageFrontendOwners } from './compose-surfaces.js';
import { connectionsOf } from './project-endpoints.js';
import path from 'node:path';
import { supportingFolder } from './site-entries.js';

const posix = path.posix;
const apiFramework = new Set(['FastAPI', 'Flask', 'Django', 'Express', 'ASP.NET Core']);
const packaging = (t) => ['Compose application', 'Container image', 'Custom runtime'].includes(t.kind);
const isInterface = (t) =>
  t.view === 'game' ||
  (t.view === 'web' && (t.adapter === 'static' || (t.framework && !apiFramework.has(t.framework))));
const location = (t) => t.sourceDir ?? t.dir;
const parent = (dir) => {
  const up = posix.dirname(dir);
  return up === '.' ? '' : up;
};
function append(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

// Ownership comes from declarations, navigation and directory boundaries. Ranking is used
// only between alternative entry methods for the same application.
export function openingProjects(targets, rank) {
  const apps = targets.filter(
    (t) =>
      !t.buildMember &&
      !t.composeMember &&
      !t.composeAggregate &&
      !t.linkedPage &&
      !t.buildOutput &&
      t.view !== 'database' &&
      (t.adapter !== 'source' || t.blocked),
  );
  const visible = apps.filter((t) => !supportingFolder(location(t)));
  const eligible = visible.length ? visible : apps;
  if (!eligible.length) {
    const data = targets.filter((t) => t.view === 'database');
    const primary = data.filter((t) => !supportingFolder(location(t)));
    return (primary.length ? primary : data).toSorted(
      (a, b) => rank(b) - rank(a) || a.entry.localeCompare(b.entry, 'en'),
    );
  }
  const owners = imageFrontendOwners(eligible);
  const byDir = new Map(),
    owned = new Set();
  for (const t of eligible) append(byDir, t.dir, t);
  for (const group of byDir.values()) {
    const ranked = group.filter((t) => packaging(t) && !t.blocked).sort((a, b) => rank(b) - rank(a));
    const wrapper =
      ranked.find((t) => t.kind === 'Custom runtime') ??
      group.find((t) => t.kind === 'Compose application') ??
      ranked[0];
    if (wrapper) {
      // An explicit recipe is authoritative. A compose file owns the services it names.
      // Other independently runnable documents alongside a Dockerfile still get a choice.
      for (const t of group)
        if (
          t !== wrapper &&
          !(wrapper.composeSelection && t.composeSelection?.stack === wrapper.composeSelection.stack) &&
          (packaging(t) || t.adapter !== 'static')
        )
          owned.add(t);
      const wrappers = wrapper.composeSelection
        ? group.filter((t) => t.composeSelection?.stack === wrapper.composeSelection.stack)
        : [wrapper];
      for (const service of wrappers.flatMap((t) => t.composition?.services ?? [])) {
        const entry = service.imageSurface?.source;
        if (entry) for (const surface of owners(service)) owned.add(surface);
        if (service.context == null || service.context === wrapper.dir) continue;
        for (const part of byDir.get(service.context) ?? [])
          if (part.adapter !== 'static' || !entry || entry === part.entry) owned.add(part);
      }
    }
    const defaultProgram = group.find((t) => t.defaultProgram);
    if (defaultProgram)
      for (const t of group) if (t !== defaultProgram && t.kind === defaultProgram.kind) owned.add(t);
    for (const t of group) {
      const delegated = t.packageGraph?.delegated;
      if (delegated)
        for (const delegate of byDir.get(delegated.directory) ?? [])
          if (delegate !== t && delegate.entry === delegated.source) owned.add(delegate);
    }
  }
  // A frontend in a wrapper folder owns its nested service project, even if that service
  // also supplies Docker, a language entry and seed commands. A sibling app remains independent.
  const byId = new Map(eligible.map((t) => [t.id, t]));
  for (const app of eligible) {
    if (owned.has(app)) continue;
    for (const link of connectionsOf(app)) {
      const service = byId.get(link.id);
      if (service && service !== app) owned.add(service);
    }
  }
  for (const [dir, group] of byDir) {
    if (!dir || !group.some((t) => apiFramework.has(t.framework) || t.composition || t.view === 'web'))
      continue;
    for (let up = parent(dir); ; up = parent(up)) {
      const segment = posix.relative(up || '.', dir).split('/')[0];
      if (/^(?:api|backend|server|services)$/i.test(segment)) {
        const interfaces = (byDir.get(up) ?? []).filter(
          (t) => isInterface(t) && !t.blocked && !owned.has(t),
        );
        if (interfaces.length === 1 && !group.some(isInterface)) {
          for (const t of group) owned.add(t);
          break;
        }
      }
      if (!up) break;
    }
  }
  const roots = eligible.filter((t) => !owned.has(t));
  // A schema inside an application is supporting evidence. A database in an independent
  // sibling project should be just as discoverable as a website or native application.
  const separateData = targets.filter(
    (t) =>
      t.view === 'database' &&
      t.dir &&
      !supportingFolder(location(t)) &&
      !eligible.some(
        (app) =>
          !app.dir ||
          app.dir === t.dir ||
          t.dir.startsWith(app.dir + '/') ||
          app.dir.startsWith(t.dir + '/'),
      ),
  );
  roots.push(...separateData);
  return (roots.length ? roots : eligible).toSorted(
    (a, b) => rank(b) - rank(a) || a.entry.localeCompare(b.entry, 'en'),
  );
}
