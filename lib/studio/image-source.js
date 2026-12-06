import path from 'node:path';
import { parseDockerfile, interpretDockerfile, fileServer } from './dockerfile.js';
import {
  buildInputs,
  buildIgnore,
  unavailableBuildInput,
  unavailableBuildMessage,
} from './build-controls.js';
const posix = path.posix;
const dir = { kind: 'directory' },
  absent = { kind: 'absent' },
  unknown = { kind: 'unknown' };
const beneath = (name, root) => root === '/' || name === root || name.startsWith(root + '/');
const literal = (p) => typeof p === 'string' && p.length <= 4096 && !/[*?[\]\\\0\r\n]/.test(p);
function contextPath(name) {
  if (!literal(name)) return;
  const v = posix.normalize(name.replace(/^\/+/, '') || '.').replace(/\/$/, '');
  if (v === '..' || v.startsWith('../')) return;
  return v === '.' ? '' : v;
}

// Answer one filesystem query backwards from the actual document root. A COPY
// can overwrite a file, overlay only part of a directory, or import a different
// stage. An unknown writer cuts off the proof until a later definite overwrite.
function fileLineage(model, service, site, lookup, ignore) {
  const memo = new Map(),
    visiting = new Set();
  let budget = 12000;
  const local = (name) => {
    const rel = contextPath(name);
    if (rel === undefined) return unknown;
    const node = lookup(posix.join(service.context || '.', rel));
    if (node.kind === 'directory') return node;
    const hidden = rel && ignore(rel);
    if (hidden === true) return absent;
    if (hidden === null) return unknown;
    return node;
  };
  function get(s, name, cut = s.writes.length) {
    if (--budget < 0 || visiting.size >= 80) return unknown;
    const key = s.index + '|' + cut + '|' + name;
    if (memo.has(key)) return memo.get(key);
    if (visiting.has(key)) return unknown;
    visiting.add(key);
    const result = walk(s, name, cut);
    visiting.delete(key);
    memo.set(key, result);
    return result;
  }
  function walk(s, name, cut) {
    for (let i = cut - 1; i >= 0; i--) {
      if (--budget < 0) return unknown;
      const op = s.writes[i];
      if (op.kind === 'barrier') return unknown;
      if (op.kind === 'dir') {
        if (beneath(op.to, name)) return dir;
        continue;
      }
      if (op.to !== name && beneath(op.to, name)) return dir;
      if (!beneath(name, op.to)) continue;
      if (op.uncertain) return unknown;
      // Numeric and named stage copies are rooted at the source image's /.
      const origin = op.from == null ? null : model.reference(op.from);
      if (op.from != null && !origin) return unknown;
      const read = (n) => (origin ? get(origin, posix.resolve('/', n)) : local(n));
      for (let j = op.sources.length - 1; j >= 0; j--) {
        const src = op.sources[j];
        if (!literal(src)) return unknown;
        const kind = read(src),
          tail = posix.relative(op.to, name);
        let result;
        if (kind.kind === 'directory') {
          if (!tail) return dir;
          result = read(posix.join(src, tail));
          if (result.kind === 'absent') continue;
        } else if (kind.kind === 'file') {
          let dest = op.to;
          if (op.directory) dest = posix.join(dest, posix.basename(src));
          else {
            const existing = get(s, dest, i);
            if (existing.kind === 'directory') dest = posix.join(dest, posix.basename(src));
            else if (existing.kind === 'unknown') return unknown;
          }
          if (dest !== name) continue;
          result = kind;
        } else if (kind.kind === 'unknown') return unknown;
        else continue;
        if (result.kind !== 'file') return result;
        if (result.steps.length >= 32) return unknown;
        return {
          ...result,
          steps: [
            ...result.steps,
            { file: service.dockerfile, line: op.line, stage: s.name ?? String(s.index) },
          ],
        };
      }
    }
    if (s.parent) return get(s.parent, name);
    return s.image?.toLowerCase() === 'scratch' ? absent : unknown;
  }
  const mount = [...(service.mounts ?? [])]
    .filter((m) => beneath(site, m.target))
    .sort((a, b) => b.target.length - a.target.length)[0];
  if (mount) {
    if (!mount.projection) return unknown;
    const mapped =
      mount.projection === 'file'
        ? site === mount.target
          ? mount.source
          : null
        : posix.join(mount.source, posix.relative(mount.target, site));
    if (mapped == null) return absent;
    const v = lookup(mapped);
    const proof = service.fieldSources?.volumes;
    return v.kind === 'file' ? { ...v, steps: proof ? [proof] : [], mounted: true } : v;
  }
  return get(model.stage, site);
}
export function imageRecipeIndex(snapshot, read) {
  const parsed = new Map(),
    filters = new Map();
  let directories;
  function lookup(file) {
    if (snapshot.files.has(file)) return { kind: 'file', file, steps: [] };
    if (!directories) {
      directories = new Set(['.']);
      for (const key of snapshot.files.keys()) {
        for (let d = posix.dirname(key); !directories.has(d); d = posix.dirname(d)) directories.add(d);
      }
    }
    return directories.has(file) ? dir : absent;
  }
  async function cached(cache, key, compile) {
    if (!cache.has(key)) {
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(key, compile(await read(key)));
    }
    return cache.get(key);
  }
  return async (service, required = false, observedServer) => {
    let model;
    if (unavailableBuildInput(snapshot, service))
      return { blocked: unavailableBuildMessage, ports: [], bases: [] };
    if (service.dockerfile) {
      if (!required && snapshot.files.get(service.dockerfile)?.size > 2 * 1024 * 1024)
        return { ports: [], bases: [] };
      const ast = await cached(parsed, service.dockerfile, parseDockerfile);
      model = interpretDockerfile(ast, service.args, service.buildTarget);
    } else {
      if (!observedServer && !service.command && !service.entrypoint) return { ports: [], bases: [] };
      model = {
        stage: {
          env: new Map(),
          ports: new Map(),
          writes: [],
          index: 0,
          image: service.image,
          shellKnown: true,
        },
        bases: [],
      };
    }
    const ports = Array.from(model.stage?.ports.values() ?? [], (p) => ({
      ...p,
      source: service.dockerfile,
      kind: 'Final image EXPOSE',
    }));
    const server = observedServer ?? fileServer(model.stage, service);
    if (!server) return { ports, bases: model.bases, missingTarget: model.missingTarget };
    const commandSource =
      service.command !== undefined
        ? service.fieldSources?.command
        : service.entrypoint !== undefined
          ? service.fieldSources?.entrypoint
          : null;
    const command = {
      file: commandSource?.file ?? (observedServer ? undefined : service.dockerfile),
      line: commandSource?.line ?? server.line,
    };
    const http = { port: server.port, source: command.file, line: command.line, kind: server.kind };
    const surface = { port: server.port, kind: server.kind, command, stage: model.stage?.name };
    if (server.root && model.stage) {
      const ignore = service.dockerfile ? buildInputs(snapshot.files, service).ignore : null;
      const filter = ignore
        ? snapshot.files.get(ignore).size > 131072
          ? () => null
          : await cached(filters, ignore, buildIgnore)
        : () => false;
      const names = server.kind.startsWith('PHP')
        ? ['index.php', 'index.html']
        : server.kind.startsWith('BusyBox')
          ? ['index.html']
          : ['index.html', 'index.htm'];
      for (const name of names) {
        const v = fileLineage(model, service, posix.join(server.root, name), lookup, filter);
        if (v.kind === 'file' && /\.html?$/i.test(v.file)) {
          Object.assign(surface, {
            source: v.file,
            document: name,
            copies: v.steps,
            mounted: !!v.mounted,
          });
          break;
        }
        if (v.kind !== 'absent') break;
      }
    }
    return { surface, bases: model.bases, ports: [http, ...ports.filter((p) => p.port !== http.port)] };
  };
}

export function primaryImageSurface(target) {
  const c = target?.composition;
  if (!c) return;
  const entry = c.services.find((s) => s.name === c.primary)?.imageSurface;
  return entry?.port === c.port ? entry : undefined;
}
