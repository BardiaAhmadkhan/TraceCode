import { composeLiteral } from './compose-values.js';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument, visit, isScalar, isMap, isSeq, isAlias, LineCounter } from 'yaml';
import { composePort, localPath } from './compose-inputs.js';

const posix = path.posix;
export const composeNames = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
];
const overrides = [
  'compose.override.yml',
  'compose.override.yaml',
  'docker-compose.override.yml',
  'docker-compose.override.yaml',
];
const resourceTypes = ['services', 'volumes', 'networks'];
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const dict = () => Object.create(null);
const remove = Symbol('remove field');

class Directive {
  constructor(tag, value) {
    this.tag = tag;
    this.value = value;
  }
}
function layer(text, file) {
  const lines = new LineCounter();
  const doc = parseDocument(text, { merge: true, lineCounter: lines, prettyErrors: false });
  const issue =
    doc.errors[0] ?? doc.warnings.find((w) => !/^Unresolved tag: !(?:override|reset)$/.test(w.message));
  if (issue)
    throw Object.assign(Error(file + ' · ' + issue.message), {
      composeDiagnostic: { file, line: lines.linePos(issue.pos?.[0] ?? 0).line },
    });
  // Mark the actual tagged YAML node so inherited values also retain their
  // instruction when the YAML library expands a merge key or an anchor.
  visit(doc, (_, node) => {
    if (node?.tag !== '!override' && node?.tag !== '!reset') return;
    const tag = node.tag,
      plain = isScalar(node) && node.type === 'PLAIN';
    const asJSON = node.toJSON.bind(node);
    node.toJSON = (...args) =>
      new Directive(tag, plain ? parseDocument(node.source ?? '').toJS() : asJSON(...args));
  });
  const value = doc.toJS({ maxAliasCount: 50 });
  if (!record(value)) throw Error(file + ' must declare a Compose mapping.');
  let remaining = 64000;
  function bounded(v, depth) {
    if (--remaining < 0 || depth > 60)
      throw Error(file + ' exceeds the Compose structural inspection limit.');
    if (v && typeof v === 'object') for (const child of Object.values(v)) bounded(child, depth + 1);
  }
  bounded(value, 0);
  const keys = Object.keys(value);
  const unknown = keys.find(
    (k) =>
      !['name', 'version', 'include', 'secrets', 'configs', ...resourceTypes].includes(k) &&
      !k.startsWith('x-'),
  );
  if (unknown) throw Error(file + ' declares unsupported Compose section ' + unknown + '.');
  const locations = new Map(),
    fieldCache = new Map();
  const resolved = (node) => (isAlias(node) ? node.resolve(doc) : node);
  // YAML merge sequences give the earlier anchor precedence; explicit fields
  // then override inherited fields, regardless of their order in the mapping.
  function fieldNodes(node, seen = new Set()) {
    const obj = resolved(node);
    if (!isMap(obj) || seen.has(obj)) return new Map();
    if (fieldCache.has(obj)) return fieldCache.get(obj);
    seen.add(obj);
    const inherited = new Map(),
      explicit = [];
    for (const pair of obj.items) {
      const key = pair.key?.value;
      if (typeof key === 'symbol' && key.description === '<<') {
        const source = resolved(pair.value),
          maps = isSeq(source) ? source.items : [source];
        for (const from of maps)
          for (const [k, v] of fieldNodes(from, seen)) if (!inherited.has(k)) inherited.set(k, v);
      } else if (typeof key === 'string') explicit.push([key, pair]);
    }
    seen.delete(obj);
    for (const [k, v] of explicit) inherited.set(k, v);
    fieldCache.set(obj, inherited);
    return inherited;
  }
  for (const [name, pair] of fieldNodes(doc.get('services', true))) {
    const lineAt = (node) => ({ file, line: lines.linePos(node.range[0]).line });
    const fields = new Map([...fieldNodes(pair.value)].map(([k, v]) => [k, lineAt(v.key)]));
    locations.set(name, { site: lineAt(pair.key), fields });
  }
  return { value, locations, expanded: 64000 - remaining };
}
function mapping(form, field) {
  if (!Array.isArray(form)) return form;
  const output = dict();
  for (const v of form) {
    if (typeof v !== 'string') throw Error('Invalid list in Compose ' + field + '.');
    if (field === 'depends_on' || field === 'networks') {
      output[v] = field === 'depends_on' ? { condition: 'service_started' } : null;
      continue;
    }
    const at = v.indexOf('=');
    output[at < 0 ? v : v.slice(0, at)] = at < 0 ? null : v.slice(at + 1);
  }
  return output;
}
function keyedItem(value, field) {
  // An inactive profile may contain unresolved addresses. Keep them opaque
  // until the effective, active service is checked by the execution compiler.
  try {
    if (field === 'ports') {
      const p = composePort(value);
      return JSON.stringify([p.ip || '0.0.0.0', p.target, p.published, p.protocol]);
    }
    if (field === 'volumes') {
      if (record(value)) return composeLiteral(value.target);
      if (typeof value === 'string') {
        const parts = composeLiteral(value).split(':');
        return parts.length === 1 ? parts[0] : parts[1];
      }
    }
  } catch {
    /* Active declarations receive the precise validation error later. */
  }
  return JSON.stringify(value);
}
function merge(base, patch, trail = []) {
  if (patch instanceof Directive) {
    if (patch.tag === '!reset') return remove;
    return merge(undefined, patch.value, trail);
  }
  const [, service, field, sub] = trail;
  if (trail[0] === 'services' && service) {
    if (
      (trail.length === 3 && ['command', 'entrypoint'].includes(field)) ||
      (trail.length === 4 && field === 'healthcheck' && sub === 'test')
    )
      return patch;
    if (trail.length === 3 && field === 'build') {
      if (typeof base === 'string') base = { context: base };
      if (typeof patch === 'string') patch = { context: patch };
    }
    if (
      (trail.length === 3 && ['environment', 'networks', 'depends_on'].includes(field)) ||
      (trail.length === 4 && field === 'build' && sub === 'args')
    ) {
      base = mapping(base, field);
      patch = mapping(patch, field);
    }
  }
  if (Array.isArray(patch)) {
    if (base != null && !Array.isArray(base))
      throw Error('Incompatible Compose sequence at ' + trail.join('.') + '.');
    const keyed = trail.length === 3 && trail[0] === 'services' && ['ports', 'volumes'].includes(field);
    const rows = new Map();
    for (const item of [...(base ?? []), ...patch]) {
      if (item instanceof Directive)
        throw Error('Apply Compose reset or override to the field containing this list.');
      const key = keyedItem(item, keyed ? field : '');
      // A later unique resource replaces the earlier entry at its original position.
      rows.set(key, item);
    }
    return [...rows.values()];
  }
  if (record(patch)) {
    if (base != null && !record(base))
      throw Error('Incompatible Compose mapping at ' + trail.join('.') + '.');
    const result = Object.assign(dict(), base);
    for (const [k, v] of Object.entries(patch)) {
      if (k.startsWith('x-') && !trail.length) continue;
      const next = merge(result[k], v, [...trail, k]);
      if (next === remove) delete result[k];
      else result[k] = next;
    }
    return result;
  }
  if (
    patch == null &&
    base != null &&
    !(trail[0] === 'services' && (field === 'environment' || (field === 'build' && sub === 'args')))
  )
    return base;
  if (base != null && typeof base === 'object' && patch != null)
    throw Error('Incompatible Compose value at ' + trail.join('.') + '.');
  return patch;
}
function localDeclaration(dir, reference) {
  if (typeof reference === 'string') reference = composeLiteral(reference);
  if (
    typeof reference !== 'string' ||
    !reference ||
    /[$\x00-\x1f?#~]/.test(reference) ||
    !/\.ya?ml$/i.test(reference)
  )
    throw Error('Compose includes require a captured local YAML file.');
  return localPath(dir, reference);
}
function emptyResources() {
  return Object.fromEntries(resourceTypes.map((k) => [k, new Map()]));
}

// Each module has its own project directory. Explicit file lists merge first;
// included resource sets then compose without overwriting one another.
export function composeDocuments() {
  const cached = new Map();
  let bytes = 0;
  return async (file, size, read) => {
    if (cached.has(file)) return cached.get(file).parsed;
    const parsed = layer(await read(file), file);
    while (cached.size && (cached.size >= 64 || bytes + size > 4 * 1024 * 1024)) {
      const oldest = cached.keys().next().value;
      bytes -= cached.get(oldest).size;
      cached.delete(oldest);
    }
    cached.set(file, { parsed, size });
    bytes += size;
    return parsed;
  };
}
export async function loadCompose(entry, files, read, getDocument = composeDocuments()) {
  const seenFiles = new Set(),
    documents = new Map(),
    models = new Map(),
    active = [];
  let bytes = 0,
    modules = 0,
    expanded = 0;
  const parent = (file) => (posix.dirname(file) === '.' ? '' : posix.dirname(file));
  async function document(file) {
    seenFiles.add(file);
    if (documents.has(file)) return documents.get(file);
    const meta = files.get(file);
    if (!meta) throw Error('Missing captured Compose file ' + file + '.');
    if (seenFiles.size > 32 || (bytes += meta.size) > 4 * 1024 * 1024)
      throw Error('The Compose configuration exceeds 32 files or 4 MiB.');
    const parsed = await getDocument(file, meta.size, read);
    expanded += parsed.expanded;
    if (expanded > 128000)
      throw Error('The effective Compose model exceeds its structural inspection limit.');
    documents.set(file, parsed);
    return parsed;
  }
  async function model(paths, dir) {
    const key = JSON.stringify([paths, dir]);
    if (active.some((set) => paths.some((p) => set.includes(p))))
      throw Error('Compose include cycle: ' + [...active.map((v) => v[0]), paths[0]].join(' → ') + '.');
    if (models.has(key)) return models.get(key);
    if (++modules > 48 || active.length >= 12)
      throw Error('The Compose include graph exceeds its module or depth limit.');
    active.push(paths);
    try {
      let effective = dict();
      const sites = new Map();
      for (const file of paths) {
        const { value, locations } = await document(file);
        effective = merge(effective, value);
        if (value.services instanceof Directive) sites.clear();
        for (const name of Object.keys(effective.services ?? {})) {
          const raw = value.services instanceof Directive ? value.services.value : value.services;
          if (!Object.hasOwn(raw ?? {}, name)) continue;
          const info = locations.get(name) ?? { site: { file }, fields: new Map() };
          if (raw[name] instanceof Directive) sites.delete(name);
          const prior = sites.get(name) ?? {
            site: info.site,
            files: [],
            fields: dict(),
            ports: new Map(),
          };
          prior.files.push(file);
          let svc = raw[name];
          if (svc instanceof Directive) svc = svc.value;
          for (const field of Object.keys(svc ?? {})) {
            const loc = info.fields.get(field) ?? info.site;
            prior.fields[field] = loc;
            if (field === 'ports') {
              const ports = svc.ports instanceof Directive ? svc.ports.value : svc.ports;
              if (Array.isArray(ports))
                for (const port of ports) prior.ports.set(keyedItem(port, 'ports'), loc);
            }
          }
          sites.set(name, prior);
        }
      }
      if (effective.secrets || effective.configs)
        throw Error(paths[0] + ' references unsupported external configuration.');
      const resources = emptyResources();
      for (const kind of resourceTypes) {
        const entries = effective[kind] ?? {};
        if (!record(entries)) throw Error(kind + ' must be a Compose mapping in ' + paths[0] + '.');
        for (const [name, value] of Object.entries(entries))
          resources[kind].set(name, {
            value,
            dir,
            source: paths[0],
            sites: kind === 'services' ? sites.get(name) : undefined,
            key,
          });
      }
      const includes = effective.include ?? [];
      if (!Array.isArray(includes)) throw Error('Compose include must be a list in ' + paths[0] + '.');
      for (const item of includes) {
        const inc = typeof item === 'string' ? { path: item } : item;
        if (!record(inc) || Object.keys(inc).some((k) => !['path', 'project_directory'].includes(k)))
          throw Error(
            'Use local Compose include paths and a captured project directory in ' + paths[0] + '.',
          );
        const list = Array.isArray(inc.path) ? inc.path : [inc.path];
        if (!list.length || list.length > 32)
          throw Error('A Compose include requires a bounded list of files.');
        const refs = list.map((v) => localDeclaration(dir, v));
        let subdir = parent(refs[0]);
        if (inc.project_directory !== undefined) {
          const directory =
            typeof inc.project_directory === 'string' && composeLiteral(inc.project_directory);
          if (!directory || /[$~\x00-\x1f]/.test(directory))
            throw Error('Use a local Compose project directory.');
          subdir = localPath(dir, directory);
          if (subdir && ![...files.keys()].some((f) => f.startsWith(subdir + '/')))
            throw Error('Missing captured Compose directory ' + subdir + '.');
        }
        const child = await model(refs, subdir);
        for (const kind of resourceTypes)
          for (const [name, resource] of child[kind]) {
            const prior = resources[kind].get(name);
            if (prior && prior !== resource) {
              const relative =
                kind === 'services' &&
                (resource.value?.build != null ||
                  (Array.isArray(resource.value?.volumes) &&
                    resource.value.volumes.some((v) =>
                      typeof v === 'string'
                        ? v.startsWith('.') || v.startsWith('/')
                        : v?.type === 'bind',
                    )));
              if (
                isDeepStrictEqual(prior.value, resource.value) &&
                (!relative || prior.dir === resource.dir)
              )
                continue;
              throw Error(
                'Conflicting ' +
                  kind +
                  ' definition ' +
                  name +
                  ' in ' +
                  prior.source +
                  ' and ' +
                  resource.source +
                  '.',
              );
            }
            resources[kind].set(name, resource);
          }
      }
      models.set(key, resources);
      return resources;
    } catch (error) {
      error.composeDiagnostic ??= { file: paths.find((f) => files.has(f)) ?? entry };
      throw error;
    } finally {
      active.pop();
    }
  }
  try {
    const dir = parent(entry),
      extra = overrides.map((v) => posix.join(dir, v)).find((v) => files.has(v));
    const resources = await model(extra ? [entry, extra] : [entry], dir);
    return {
      definition: Object.fromEntries(
        resourceTypes.map((kind) => [
          kind,
          Object.fromEntries([...resources[kind]].map(([k, r]) => [k, r.value])),
        ]),
      ),
      origins: resources.services,
      files: [...seenFiles],
    };
  } catch (error) {
    error.composeFiles = [...seenFiles];
    throw error;
  }
}
export function singleCompose(text) {
  const { value } = layer(text, 'Compose file');
  if (value.include || value.secrets || value.configs)
    throw Error('This Compose project references additional configuration.');
  return merge(undefined, value);
}
export function portSite(origin, value) {
  return origin?.sites?.ports.get(keyedItem(value, 'ports'));
}

// A module may be referenced by several independent roots. A cyclic invalid
// group keeps a visible representative so its diagnostic remains accessible.
export function markIncludedProjects(targets) {
  const entries = new Map(
    targets.filter((t) => t.kind === 'Compose application').map((t) => [t.entry, t]),
  );
  const parents = new Map();
  for (const target of entries.values())
    for (const file of target.composeFiles ?? []) {
      if (file === target.entry || !entries.has(file)) continue;
      if (!parents.has(file)) parents.set(file, []);
      parents.get(file).push(target);
    }
  const order = (a, b) =>
    a.entry.split('/').length - b.entry.split('/').length || a.entry.localeCompare(b.entry, 'en');
  for (const t of entries.values()) {
    // composeFiles already contains the transitive declarations of this root.
    const owners = parents.get(t.entry) ?? [];
    if (owners.some((p) => !t.composeFiles?.includes(p.entry) || order(p, t) < 0))
      t.composeMember = true;
  }
}
