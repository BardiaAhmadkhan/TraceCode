import { composeLiteral as literal } from './compose-values.js';
import {
  serviceMount,
  serviceHealth,
  serviceNetworks,
  commandWords,
  localPath,
  composePort,
  expandPort,
} from './compose-inputs.js';
import { singleCompose, portSite } from './compose-model.js';
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const forbidden = [
  'privileged',
  'devices',
  'device_cgroup_rules',
  'cap_add',
  'security_opt',
  'network_mode',
  'pid',
  'ipc',
  'uts',
  'userns_mode',
  'cgroup',
  'volumes_from',
  'secrets',
  'configs',
  'env_file',
  'extra_hosts',
  'external_links',
  'extends',
  'provider',
  'runtime',
  'gpus',
  'post_start',
  'pre_stop',
];
export { localPath } from './compose-inputs.js';
function cmdArray(input) {
  if (input == null) return undefined;
  if (typeof input === 'string') return commandWords(literal(input));
  if (!Array.isArray(input) || input.some((x) => typeof x !== 'string' || x.includes('\0')))
    throw new Error('Use an explicit argument array for Compose command and entrypoint overrides.');
  return input.map(literal);
}
export function composePlan(text, dir, all) {
  return planComposition(singleCompose(text), dir, all);
}
export function planComposition(m, dir, all, origins) {
  const services = m.services;
  if (
    !services ||
    typeof services !== 'object' ||
    Array.isArray(services) ||
    Object.keys(services).length > 256
  )
    throw new Error('Select a Compose project with at most 256 declared services.');
  const plans = [],
    networks = new Set(),
    aliases = new Set(),
    serviceKeys = new Set();
  for (const [name, s] of Object.entries(services)) {
    if (!safeName.test(name) || !s || typeof s !== 'object')
      throw new Error('Invalid Compose service.');
    if (
      s.profiles !== undefined &&
      (!Array.isArray(s.profiles) || s.profiles.some((p) => typeof p !== 'string' || !p))
    )
      throw Error('Invalid Compose service profiles.');
    if (s.profiles?.length) continue;
    if (plans.length >= 12) throw Error('Select a Compose project with 1–12 active local services.');
    if (serviceKeys.has(name.toLowerCase()))
      throw Error('Service names must remain distinct in private DNS.');
    serviceKeys.add(name.toLowerCase());
    const origin = origins?.get(name),
      base = origin?.dir ?? dir;
    const diagnostic = (field, message) => {
      const site = origin?.sites?.fields[field] ?? origin?.sites?.site;
      return Object.assign(
        Error(message),
        site ? { composeDiagnostic: { ...site, service: name, field } } : {},
      );
    };
    const inspect = (field, fn) => {
      try {
        return fn();
      } catch (e) {
        throw diagnostic(field, e.message);
      }
    };
    const unsafe = forbidden.find((k) => s[k] !== undefined && s[k] !== false);
    if (unsafe)
      throw diagnostic(unsafe, name + ' requires unsupported Compose setting ' + unsafe + '.');
    const supported = new Set([
      'build',
      'image',
      'ports',
      'expose',
      'environment',
      'depends_on',
      'volumes',
      'profiles',
      'command',
      'entrypoint',
      'container_name',
      'networks',
      'healthcheck',
      'working_dir',
      'init',
      'read_only',
    ]);
    const other = Object.keys(s).find((k) => !supported.has(k) && !k.startsWith('x-'));
    if (other) throw diagnostic(other, name + ' declares unsupported Compose setting ' + other + '.');
    const attachments = inspect('networks', () => serviceNetworks(s, m.networks));
    for (const net of attachments) networks.add(net.name);
    const alias = s.container_name;
    if (
      alias !== undefined &&
      (typeof alias !== 'string' ||
        !safeName.test(alias) ||
        (alias !== name && Object.hasOwn(services, alias)) ||
        aliases.has(alias))
    )
      throw Error('Compose service aliases must be unambiguous private DNS names.');
    if (alias) aliases.add(alias);
    const health = inspect('healthcheck', () => serviceHealth(s.healthcheck));
    const b = typeof s.build === 'string' ? { context: s.build } : s.build;
    if (b && Object.keys(b).some((k) => !['context', 'dockerfile', 'target', 'args'].includes(k)))
      throw new Error('Unsupported build inputs in ' + name + '.');
    const context = b ? localPath(base, literal(b.context ?? '.')) : null;
    const dockerfile = b ? localPath(context, literal(b.dockerfile ?? 'Dockerfile')) : null;
    if (b && !all.has(dockerfile)) throw diagnostic('build', 'Missing Dockerfile: ' + dockerfile);
    const image = s.image ? inspect('image', () => literal(s.image)) : null;
    if (!b && (!image || !/^[-a-zA-Z0-9_.:/@]+$/.test(image) || image.startsWith('-')))
      throw new Error('A valid image or Dockerfile is required for ' + name + '.');
    function addresses(field) {
      return inspect(field, () => {
        const values = s[field] ?? [];
        if (!Array.isArray(values) || values.length > 128)
          throw Error('Invalid or oversized port list for ' + name + '.');
        const result = [];
        for (const value of values) {
          const rows = expandPort(composePort(value)),
            site = field === 'ports' ? portSite(origin, value) : null;
          if (result.length + rows.length > 512)
            throw Error('Expanded ports exceed 512 addresses for ' + name + '.');
          result.push(...rows.map((m) => ({ ...m, site })));
        }
        return result.filter((m) => m.protocol === 'tcp');
      });
    }
    const mappings = addresses('ports'),
      ports = [...new Set(mappings.map((m) => m.target))],
      expose = [...new Set(addresses('expose').map((m) => m.target))];
    const env = Array.isArray(s.environment)
      ? Object.fromEntries(
          s.environment.map((v) => {
            const at = v.indexOf('=');
            if (at < 1) throw new Error('Host environment inheritance is unavailable.');
            return [v.slice(0, at), v.slice(at + 1)];
          }),
        )
      : { ...s.environment };
    for (const [k, v] of Object.entries(env)) {
      if (!/^[A-Za-z_][\w]*$/.test(k) || v == null)
        throw new Error('Invalid or inherited environment in ' + name);
      env[k] = inspect('environment', () => literal(v));
    }
    if (s.volumes !== undefined && (!Array.isArray(s.volumes) || s.volumes.length > 64))
      throw Error('A service supports up to 64 declared mounts.');
    const mounts = inspect('volumes', () =>
      (s.volumes ?? []).map((v) => serviceMount(v, base, all, m.volumes, localPath)),
    );
    const destinations = new Set();
    for (const v of mounts) {
      if (destinations.has(v.target)) throw Error('Duplicate Compose mount destination.');
      destinations.add(v.target);
    }
    const dependencies = Array.isArray(s.depends_on) ? s.depends_on : Object.keys(s.depends_on ?? {});
    const conditions = Array.isArray(s.depends_on)
      ? {}
      : Object.fromEntries(
          Object.entries(s.depends_on ?? {}).map(([k, v]) => [k, v?.condition ?? 'service_started']),
        );
    for (const v of Object.values(conditions))
      if (!['service_started', 'service_healthy', 'service_completed_successfully'].includes(v))
        throw new Error('Unsupported service dependency condition.');
    const workingDir = typeof s.working_dir === 'string' ? literal(s.working_dir) : s.working_dir;
    if (
      workingDir !== undefined &&
      (typeof workingDir !== 'string' ||
        !workingDir.startsWith('/') ||
        /[\x00-\x1f\\]/.test(workingDir))
    )
      throw Error(name + ' requires an absolute container working directory.');
    if (s.init !== undefined && typeof s.init !== 'boolean')
      throw Error('Invalid Compose init setting.');
    if (s.read_only !== undefined && s.read_only !== true)
      throw Error(name + ' requires a writable container filesystem outside its sandbox volumes.');
    const args = inspect('build', () => {
      let raw = b?.args ?? {};
      if (Array.isArray(raw)) {
        raw = Object.fromEntries(
          raw.map((item) => {
            const at = typeof item === 'string' ? item.indexOf('=') : -1;
            if (at < 1) throw Error('Build arguments require an explicit value in the project.');
            return [item.slice(0, at), item.slice(at + 1)];
          }),
        );
      }
      if (
        !raw ||
        typeof raw !== 'object' ||
        Object.entries(raw).some(([k, v]) => !safeName.test(k) || v == null || typeof v === 'object')
      )
        throw Error('Use literal named build arguments.');
      return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, literal(v)]));
    });
    plans.push({
      name,
      image,
      context,
      dockerfile,
      ...(alias && alias !== name && { alias }),
      ...(health && { health }),
      networks: attachments,
      ...(workingDir && { workingDir }),
      ...(s.init && { init: true }),
      ...(origin?.sites && {
        source: origin.sites.site,
        configurationFiles: origin.sites.files,
        fieldSources: origin.sites.fields,
      }),
      published: mappings
        .filter(
          (v) =>
            v.protocol === 'tcp' &&
            v.published &&
            ['', '127.0.0.1', '0.0.0.0', '::1', '::'].includes(v.ip),
        )
        .map((v) => ({
          port: v.published,
          target: v.target,
          ...(v.site && { source: v.site.file, line: v.site.line }),
        })),
      httpPorts: [
        ...new Set(
          mappings.filter((v) => v.protocol === 'tcp' && v.application === 'http').map((v) => v.target),
        ),
      ],
      buildTarget: b?.target == null ? undefined : literal(b.target),
      args,
      env,
      ports,
      expose,
      mounts,
      dependencies,
      conditions,
      command: inspect('command', () => cmdArray(s.command)),
      entrypoint: inspect('entrypoint', () => cmdArray(s.entrypoint)),
    });
  }
  if (networks.size > 12) throw Error('The application declares more than 12 active private networks.');
  const ordered = [],
    seen = new Set(),
    visiting = new Set(),
    byName = new Map(plans.map((p) => [p.name, p]));
  function visit(p) {
    if (seen.has(p.name)) return;
    if (visiting.has(p.name)) {
      const trail = [...visiting];
      throw new Error(
        'Compose dependencies contain a cycle: ' +
          [...trail.slice(trail.indexOf(p.name)), p.name].join(' → ') +
          '.',
      );
    }
    visiting.add(p.name);
    for (const dep of p.dependencies) {
      if (!byName.has(dep)) throw new Error('Unknown service dependency ' + dep);
      visit(byName.get(dep));
    }
    visiting.delete(p.name);
    seen.add(p.name);
    ordered.push(p);
  }
  for (const p of plans) visit(p);
  if (!ordered.length) throw new Error('No default-profile services.');
  const exposed = ordered.filter((p) => p.ports.length);
  const chosen =
    exposed.find((p) => p.httpPorts.length) ??
    exposed.find((p) => /^(web|frontend|app|gateway)$/.test(p.name)) ??
    exposed.find((p) => /^(?:api|backend|server)$/i.test(p.name)) ??
    exposed.at(-1) ??
    ordered.filter((p) => p.expose.length).at(-1) ??
    ordered.at(-1);
  return {
    services: ordered,
    primary: chosen.name,
    port: chosen.httpPorts[0] ?? chosen.ports[0] ?? chosen.expose[0],
    networks: [...networks].sort(),
    serviceNames: ordered.map((p) => p.name),
  };
}
