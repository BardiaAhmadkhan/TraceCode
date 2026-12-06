import { attachmentsOf, networkLayout } from './compose-networks.js';
import { accountFile, imageIdentity } from './service-identity.js';
import { waitForService, stoppedServiceMessage } from '../reasoning/service-readiness.js';
import { waitForWeb } from './web-readiness.js';
import { scanImageFilesystem } from './launch-scan.js';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { call, image, Bridge, helperImage } from './engine.js';
import { imageRecipeIndex } from './image-source.js';
import { parseDockerfile, interpretDockerfile, serverFromImageConfig } from './dockerfile.js';
import { buildProjectImage } from './build-input.js';
import { entry, projectLink, projectionTar, reviewedBytes } from './archive.js';
import { childProcess } from './process.js';

const guard = [
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--memory',
  '1024m',
  '--pids-limit',
  '256',
  '--cpus',
  '2',
  '--read-only',
  '--tmpfs',
  '/tmp:rw,exec,nosuid,nodev,size=384m,mode=1777',
];
async function* probeLayer(tag) {
  yield* entry(
    'Dockerfile',
    Buffer.from(
      'FROM ' +
        tag +
        '\nCOPY probe.cjs sqlite.cjs /opt/tracecode/\nENV NODE_OPTIONS="${NODE_OPTIONS} --require=/opt/tracecode/probe.cjs"\n',
    ),
    0o644,
  );
  for (const file of ['probe.cjs', 'sqlite.cjs'])
    yield* entry(file, await readFile(new URL('./guest/' + file, import.meta.url)), 0o444);
  yield Buffer.alloc(1024);
}
const inputDirectory = (index) => '/.tracecode-inputs/p' + index;
export function* serviceLayer(base, service) {
  const instructions = ['FROM ' + base];
  const links = [];
  service.mounts.forEach((mount, i) => {
    if (mount.projection === 'file')
      links.push(...projectLink(mount.target.slice(1), inputDirectory(i) + '/content'));
  });
  if (links.length) instructions.push('ADD tracecode-links.tar /');
  if (service.health) instructions.push(service.health.instruction);
  yield* entry('Dockerfile', Buffer.from(instructions.join('\n') + '\n'), 0o444);
  if (links.length)
    yield* entry('tracecode-links.tar', Buffer.concat([...links, Buffer.alloc(1024)]), 0o444);
  yield Buffer.alloc(1024);
}
export class ImageProject {
  constructor(provider, snapshot, target, session) {
    Object.assign(this, { provider, snapshot, target, session });
    this.prefix = 'tcstudio-' + randomBytes(9).toString('hex');
    this.network = this.prefix + '-net';
    this.networkIds = new Map();
    this.collectors = new Map();
    this.containers = [];
    this.volumes = new Map();
    this.tags = [];
    this.children = [];
  }
  async version(service) {
    const p = this.provider,
      s = this.session;
    if (!service.dockerfile) return image(p, service.image, s);
    const dockerfile = await reviewedBytes(
      path.join(this.snapshot.root, service.dockerfile),
      this.snapshot.files.get(service.dockerfile),
    );
    const model = interpretDockerfile(
      parseDockerfile(dockerfile.toString('utf8')),
      service.args,
      service.buildTarget,
    );
    const tag = this.prefix + '-' + service.name.toLowerCase() + ':build';
    this.tags.push(tag);
    s.phase('building');
    s.log('Build ' + service.dockerfile);
    const args = ['build', '--label', 'org.tracecode.session=' + this.snapshot.lease.id, '--tag', tag];
    if (service.buildTarget) args.push('--target', service.buildTarget);
    for (const [k, v] of Object.entries(service.args ?? {})) args.push('--build-arg', k + '=' + v);
    const inputs = await buildProjectImage(p, this.snapshot, service, args, model.anyNode, s);
    if (inputs) {
      this.buildInputs ??= new Map();
      this.buildInputs.set(service.name, inputs);
    }
    let ref = tag;
    if (
      model.stage?.node &&
      !JSON.parse(
        (
          await call(p, ['image', 'inspect', '--format', '{{json .Config.OnBuild}}', tag], {
            signal: s.signal,
          })
        ).toString(),
      )?.length
    ) {
      ref = tag.replace(':build', ':inspect');
      this.tags.push(ref);
      await call(
        p,
        ['build', '--label', 'org.tracecode.session=' + this.snapshot.lease.id, '--tag', ref, '-'],
        { signal: s.signal, timeout: 120000, onOutput: s.log, input: probeLayer(tag) },
      );
    }
    return (await call(p, ['image', 'inspect', '--format', '{{.Id}}', ref], { signal: s.signal }))
      .toString()
      .trim();
  }
  async configuredImage(service) {
    const ref = await this.version(service);
    if (!service.health && !service.mounts.some((m) => m.projection === 'file')) return ref;
    const tag = this.prefix + '-' + service.name.toLowerCase() + ':configured';
    const options = { signal: this.session.signal };
    const triggers = JSON.parse(
      (
        await call(
          this.provider,
          ['image', 'inspect', '--format', '{{json .Config.OnBuild}}', ref],
          options,
        )
      ).toString(),
    );
    if (triggers?.length)
      throw Error(
        'A service image with ONBUILD triggers cannot be extended with captured files or health overrides.',
      );
    let source;
    if (service.dockerfile) source = this.tags.at(-1);
    else {
      const digests =
        JSON.parse(
          (
            await call(
              this.provider,
              ['image', 'inspect', '--format', '{{json .RepoDigests}}', ref],
              options,
            )
          ).toString(),
        ) ?? [];
      source = digests.find((v) => /^[a-z0-9][a-z0-9._/:~-]*@sha256:[a-f0-9]{64}$/.test(v));
      if (!source)
        throw Error(
          'A service with a captured file or health override requires a locally verified registry digest or a project Dockerfile.',
        );
    }
    this.tags.push(tag);
    await call(
      this.provider,
      [
        'build',
        '--network',
        'none',
        '--pull=false',
        '--label',
        'org.tracecode.session=' + this.snapshot.lease.id,
        '--tag',
        tag,
        '-',
      ],
      { ...options, input: serviceLayer(source, service), timeout: 120000 },
    );
    return (await call(this.provider, ['image', 'inspect', '--format', '{{.Id}}', tag], options))
      .toString()
      .trim();
  }
  async identity(ref, config, service) {
    if (/^\d+:\d+$/.test(config.User ?? '') && !/^0:/.test(config.User))
      return imageIdentity(config, service.image);
    const name = this.prefix + '-identity-' + service.name.toLowerCase(),
      options = { signal: this.session.signal };
    this.containers.push(name);
    await call(
      this.provider,
      [
        'create',
        '--name',
        name,
        '--label',
        'org.tracecode.session=' + this.snapshot.lease.id,
        '--network',
        'none',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--entrypoint',
        '/bin/true',
        ref,
      ],
      options,
    );
    try {
      const get = async (file) => {
        try {
          return accountFile(
            await call(this.provider, ['cp', name + ':/etc/' + file, '-'], {
              ...options,
              maxBytes: 512 * 1024,
            }),
            file,
          );
        } catch {
          this.session.signal.throwIfAborted();
        }
      };
      const passwd = await get('passwd');
      const group = String(config.User ?? '').split(':')[1];
      return imageIdentity(
        config,
        service.image,
        passwd,
        group && !/^\d+$/.test(group) ? await get('group') : undefined,
      );
    } finally {
      await call(this.provider, ['rm', '-v', name], { timeout: 15000 }).catch(() => {});
    }
  }
  async start(onPrimaryReady) {
    const p = this.provider,
      s = this.session,
      c = this.target.composition;
    s.phase('provisioning');
    const layout = networkLayout(c.services);
    for (const [i, net] of layout.networks.entries()) {
      const name = i === 0 ? this.network : this.network + '-' + i;
      this.networkIds.set(net.name, name);
      await call(
        p,
        [
          'network',
          'create',
          '--internal',
          '--label',
          'org.tracecode.sandbox=1',
          '--label',
          'org.tracecode.session=' + this.snapshot.lease.id,
          name,
        ],
        { signal: s.signal },
      );
    }
    this.helper = c.port || layout.networks.length > 1 ? await image(p, helperImage, s) : null;
    if (layout.networks.length > 1)
      for (const network of layout.collectors) await this.startCollector(network);
    const versions = [];
    let observedServer;
    const probes = new Map();
    const primary = c.services.find((v) => v.name === c.primary);
    const dependenciesReady = async (svc) => {
      for (const [dep, condition] of Object.entries(svc.conditions))
        if (condition !== 'service_started')
          await waitForService({
            name: dep,
            condition,
            check: probes.get(dep),
            signal: s.signal,
            sleep: (ms, signal) => delay(ms, undefined, { signal }),
            inspect: async () =>
              JSON.parse(
                (
                  await call(
                    p,
                    ['inspect', '--format', '{{json .State}}', this.prefix + '-' + dep.toLowerCase()],
                    { signal: s.signal },
                  )
                ).toString(),
              ),
          }).catch(async (error) => {
            const detail = await this.launchFailure(dep, null, error);
            if (detail === error) throw error;
            throw Error(error.message + ' ' + detail.message, { cause: error });
          });
    };
    this.dependenciesReady = dependenciesReady;
    for (const svc of c.services) {
      if (Object.keys(svc.conditions).length) s.phase('preparing', svc.name);
      await dependenciesReady(svc);
      const ref = await this.configuredImage(svc),
        container = this.prefix + '-' + svc.name.toLowerCase();
      const config = JSON.parse(
        (
          await call(p, ['image', 'inspect', '--format', '{{json .Config}}', ref], { signal: s.signal })
        ).toString(),
      );
      if (
        !c.port &&
        c.services.length === 1 &&
        !s.bridgeOnly &&
        this.target.view === 'console' &&
        s.showObservedPreview
      )
        observedServer = serverFromImageConfig(config, svc);
      probes.set(svc.name, config.Healthcheck);
      const { user, owner } = await this.identity(ref, config, svc);
      const attachments = attachmentsOf(svc);
      const aliases = (net) => [
        ...new Set([svc.name, ...(svc.alias ? [svc.alias] : []), ...net.aliases]),
      ];
      const args = [
        'create',
        '--name',
        container,
        '--label',
        'org.tracecode.sandbox=1',
        '--label',
        'org.tracecode.session=' + this.snapshot.lease.id,
        '--network',
        this.networkIds.get(attachments[0].name),
        ...aliases(attachments[0]).flatMap((name) => ['--network-alias', name]),
        ...guard,
        '--user',
        user,
      ];
      if (
        (config.Env ?? []).some((x) => x.startsWith('PGDATA=')) &&
        (config.Env ?? []).some((x) => x.startsWith('PG_MAJOR='))
      )
        args.push('--tmpfs', '/var/run/postgresql:rw,noexec,nosuid,nodev,size=1m,mode=1777');
      if (svc.workingDir) args.push('--workdir', svc.workingDir);
      if (svc.init) args.push('--init');
      if (!c.port && svc.name === c.primary) args.push('-i');
      for (const [i, m] of svc.mounts.entries()) {
        const key = m.projection
          ? 'captured:' + m.source
          : m.source
            ? 'volume:' + m.source
            : 'anonymous:' + svc.name + '-' + i;
        if (!this.volumes.has(key)) {
          const vol = this.prefix + '-vol-' + this.volumes.size;
          this.volumes.set(key, vol);
          await call(
            p,
            [
              'volume',
              'create',
              '--label',
              'org.tracecode.sandbox=1',
              '--label',
              'org.tracecode.session=' + this.snapshot.lease.id,
              vol,
            ],
            { signal: s.signal },
          );
          const base = await image(p, 'alpine:3.23', s);
          const seed = this.prefix + '-seed-' + this.volumes.size;
          this.containers.push(seed);
          await call(
            p,
            [
              'run',
              '--rm',
              '--name',
              seed,
              '--label',
              'org.tracecode.session=' + this.snapshot.lease.id,
              ...(m.projection ? ['-i'] : []),
              '--network',
              'none',
              '--read-only',
              '--cap-drop',
              'ALL',
              ...(!m.projection && owner ? ['--cap-add', 'CHOWN'] : []),
              '-v',
              vol + ':/data',
              '--entrypoint',
              ...(m.projection
                ? ['sh', base, '-ec', 'tar -xf - -C /data && chmod -R a+rwX /data']
                : owner
                  ? ['sh', base, '-ec', 'chmod 1777 /data && chown "$1" /data', 'sh', owner]
                  : ['chmod', base, '1777', '/data']),
            ],
            {
              signal: s.signal,
              ...(m.projection && {
                input: projectionTar(this.snapshot, m, s.signal),
                timeout: 120000,
              }),
            },
          );
        }
        const dest = m.projection === 'file' ? inputDirectory(i) : m.target;
        args.push(
          '--mount',
          'type=volume,src=' +
            this.volumes.get(key) +
            ',dst=' +
            dest +
            (m.readOnly ? ',readonly' : '') +
            (m.projection ? ',volume-nocopy' : ''),
        );
      }
      const route = layout.routes[svc.name];
      const collector = this.collectors.get(route.collector)?.name ?? c.primary;
      for (const [k, v] of Object.entries({
        ...svc.env,
        TRACECODE_STUDIO_SERVICE: 'project.' + svc.name,
        TRACECODE_STUDIO_COLLECTOR: collector,
        TRACECODE_STUDIO_PEERS: route.peers.join(','),
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://' + collector + ':4318/v1/traces',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL:
          (svc.env?.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? svc.env?.OTEL_EXPORTER_OTLP_PROTOCOL) ===
          'http/json'
            ? 'http/json'
            : 'http/protobuf',
      }))
        args.push('-e', k + '=' + v);
      if (svc.entrypoint?.length) args.push('--entrypoint', svc.entrypoint[0]);
      if (svc.entrypoint?.length === 0) args.push('--entrypoint', '');
      this.containers.push(container);
      await call(p, [...args, ref, ...(svc.entrypoint?.slice(1) ?? []), ...(svc.command ?? [])], {
        signal: s.signal,
      });
      for (const net of attachments.slice(1)) {
        await call(
          p,
          [
            'network',
            'connect',
            ...aliases(net).flatMap((name) => ['--alias', name]),
            this.networkIds.get(net.name),
            container,
          ],
          { signal: s.signal },
        );
      }
      await scanImageFilesystem(p, this.snapshot, s, container, svc.name);
      await dependenciesReady(svc);
      await this.startService(svc.name, container);
      this.followLogs(svc.name, container);
      const inputs = this.buildInputs?.get(svc.name);
      versions.push({ service: svc.name, imageId: ref, user, ...(inputs && { buildInputs: inputs }) });
      if (onPrimaryReady && c.port && svc === primary && svc !== c.services.at(-1)) {
        // A scanned web process may already serve its UI while independent services
        // prepare. A frontend that needs a later peer must never block that peer.
        this.earlyPrimary = this.probeEarlyPrimary(primary.name, c.port, onPrimaryReady);
      }
    }
    const app = this.prefix + '-' + primary.name.toLowerCase();
    s.resolved = {
      image: c.services.length === 1 ? (primary.image ?? primary.dockerfile) : 'Compose project',
      imageId: versions.find((v) => v.service === c.primary)?.imageId,
      services: versions,
      network:
        layout.networks.length === 1
          ? 'private project network'
          : layout.networks.length + ' isolated project networks',
      ...(layout.networks.length > 1 && {
        privateNetworks: layout.networks,
        traceCollectors: [...this.collectors.values()].map((v) => v.state),
      }),
    };
    if (s.groupedEndpoints) {
      // The browser owns individual endpoints. A Compose default service is not
      // the lifetime of its healthy siblings in this case.
      s.phase('running');
      return;
    }
    const wait = childProcess(p.program, [...p.prefix, 'wait', app]);
    this.children.push(wait);
    let out = '';
    wait.stdout.on('data', (b) => (out += b));
    wait.stderr.resume();
    wait.on('error', (e) => s.fail(e));
    wait.on('close', (code) => {
      if (s.signal.aborted || code !== 0) return;
      s.exitCode = Number(out.trim());
      if (!s.exitCode) s.phase('completed');
      else s.fail(new Error('Application exited with code ' + s.exitCode), 'process');
    });
    if (!c.port) {
      this.app = childProcess(p.program, [...p.prefix, 'attach', '--sig-proxy=false', app]);
      this.children.push(this.app);
      this.app.on('error', () => {});
      this.app.stdin.on('error', () => {});
      this.app.stdout.resume();
      this.app.stderr.resume();
      if (s.status !== 'completed' && s.status !== 'failed') s.phase('running');
      if (observedServer && s.status === 'running') {
        this.observeAbort = new AbortController();
        this.observation = this.observeWeb(primary, observedServer);
      }
      return;
    }
    s.phase('starting');
    const early = await this.earlyPrimary;
    s.signal.throwIfAborted();
    const { bridge, ready } = early ?? (await this.privateBridge(c.primary, c.port, true));
    this.bridge = bridge;
    Object.assign(s.resolved, { port: c.port, entryStatus: ready.status, entryMethod: ready.method });
  }
  async observeWeb(service, server) {
    const s = this.session;
    const signal = AbortSignal.any([s.signal, this.observeAbort.signal]);
    let opened,
      published = false;
    try {
      this.helper ??= await image(this.provider, helperImage, { signal, log: s.log });
      signal.throwIfAborted();
      opened = await this.privateBridge(service.name, server.port, true, signal);
      signal.throwIfAborted();
      if (this.closing || s.status !== 'running') return;
      const read = async (file) =>
        (
          await reviewedBytes(path.join(this.snapshot.root, file), this.snapshot.files.get(file))
        ).toString('utf8');
      const facts = await imageRecipeIndex(this.snapshot, read)(service, false, server);
      signal.throwIfAborted();
      this.bridge = opened.bridge;
      published = await s.showObservedPreview(
        facts.surface ?? { kind: server.kind, port: server.port },
        opened.ready,
      );
    } catch (error) {
      if (!signal.aborted && !this.closing) s.log('Image HTTP verification: ' + error.message);
    } finally {
      if (opened && !published) {
        if (this.bridge === opened.bridge) this.bridge = null;
        await this.releaseBridge(opened);
      }
    }
  }
  async probeEarlyPrimary(name, port, onReady) {
    let opened;
    try {
      opened = await this.privateBridge(name, port, true);
    } catch {
      // Readiness may depend on a service still in preparation. The normal
      // probe runs again once all declared services have started.
      return null;
    }
    if (this.closing || this.session.signal.aborted) return null;
    this.bridge = opened.bridge;
    try {
      await onReady();
    } catch (error) {
      if (!this.session.signal.aborted && !this.closing)
        this.session.log('The preview will open after service preparation. ' + error.message);
    }
    return opened;
  }
  followLogs(name, container, since) {
    const log = childProcess(this.provider.program, [
      ...this.provider.prefix,
      'logs',
      '--follow',
      ...(since ? ['--since', since] : []),
      container,
    ]);
    this.children.push(log);
    log.on('error', () => {});
    log.once('close', () => {
      this.children = this.children.filter((p) => p !== log);
    });
    for (const stream of [log.stdout, log.stderr])
      stream.on('data', (b) => this.session.log('[' + name + '] ' + b.toString()));
  }
  endpointError(name, port) {
    const process = this.extraBridges?.get(JSON.stringify([name, port]))?.proc;
    return (
      this.serviceFailures?.get(name) ??
      (process && (process.exitCode !== null || process.signalCode !== null)
        ? 'The private connection to ' + name + ' closed.'
        : undefined)
    );
  }
  async releaseBridge(extra) {
    extra.proc.stdin.end();
    extra.proc.kill();
    try {
      await call(this.provider, ['rm', '-f', '-v', extra.name], { timeout: 10000 });
      this.containers = this.containers.filter((n) => n !== extra.name);
    } catch {} // The session lease still owns an unconfirmed removal.
  }
  monitorService(service) {
    this.monitored ??= new Map();
    if (this.monitored.has(service)) return;
    const proc = childProcess(this.provider.program, [
      ...this.provider.prefix,
      'wait',
      this.prefix + '-' + service.toLowerCase(),
    ]);
    this.monitored.set(service, proc);
    this.children.push(proc);
    proc.once('close', () => {
      this.children = this.children.filter((p) => p !== proc);
    });
    let result = '';
    proc.stdout.on('data', (part) => {
      result = (result + part).slice(-24);
    });
    proc.stderr.resume();
    proc.on('error', () => {});
    proc.on('close', (code) => {
      if (this.monitored.get(service) !== proc) return;
      this.monitored.delete(service);
      if (!this.session.signal.aborted) {
        this.serviceFailures ??= new Map();
        this.serviceFailures.set(
          service,
          code === 0 && /^\d+$/.test(result.trim())
            ? 'Service ' + service + ' stopped (exit ' + result.trim() + ').'
            : 'TraceCode lost the status of ' + service + '.',
        );
      }
    });
  }
  async endpoint(service, port, repair = false) {
    const c = this.target.composition;
    const item = c.services.find((v) => v.name === service);
    if (!item || ![...(item.ports ?? []), ...(item.expose ?? [])].includes(port))
      throw Error('This service has no declared HTTP port at the requested address.');
    const primary = service === c.primary && port === c.port;
    if (primary && !this.session.groupedEndpoints) return this.bridge;
    const serviceStopped = this.serviceFailures?.get(service);
    const failure = this.endpointError(service, port);
    this.extraBridges ??= new Map();
    if (failure) {
      if (!repair) throw Error(failure);
      if (serviceStopped) {
        await this.dependenciesReady(item);
        const container = this.prefix + '-' + service.toLowerCase(),
          opts = { signal: this.session.signal };
        if (
          (await call(this.provider, ['inspect', '--format', '{{.State.Running}}', container], opts))
            .toString()
            .trim() !== 'true'
        ) {
          const since = new Date().toISOString();
          await this.startService(service, container);
          this.followLogs(service, container, since);
        }
      }
      for (const [id, extra] of this.extraBridges)
        if (extra.service === service && (serviceStopped || extra.port === port)) {
          await this.releaseBridge(extra);
          this.extraBridges.delete(id);
        }
      this.serviceFailures?.delete(service);
    }
    if (service !== c.primary || this.session.groupedEndpoints) this.monitorService(service);
    const key = JSON.stringify([service, port]);
    if (!this.extraBridges.has(key)) {
      const opened = await this.privateBridge(service, port, primary);
      this.extraBridges.set(key, { ...opened, service, port });
    }
    return this.extraBridges.get(key).bridge;
  }
  async bridgeProcess(name, network, port) {
    const p = this.provider,
      s = this.session;
    this.bridgeCode ??= await readFile(new URL('./guest/bridge.cjs', import.meta.url), 'utf8');
    s.signal.throwIfAborted();
    if (this.closing) throw Error('The project sandbox is closing.');
    const proc = childProcess(p.program, [
      ...p.prefix,
      'run',
      '--rm',
      '-i',
      '--name',
      name,
      '--label',
      'org.tracecode.session=' + this.snapshot.lease.id,
      ...network,
      ...guard,
      '--user',
      '1000:1000',
      '-e',
      'TRACECODE_PRIVATE_NETWORK=1',
      '--entrypoint',
      'node',
      this.helper,
      '-e',
      this.bridgeCode,
      String(port),
    ]);
    this.children.push(proc);
    proc.once('close', () => {
      this.children = this.children.filter((p) => p !== proc);
    });
    return { proc, bridge: new Bridge(proc, s) };
  }
  async bridgeReady(bridge, ownerSignal = this.session.signal) {
    const timer = AbortSignal.timeout(20000);
    const signal = AbortSignal.any([timer, ownerSignal]);
    let cancel;
    try {
      await Promise.race([
        bridge.ready,
        new Promise((_, reject) => {
          cancel = () =>
            reject(
              ownerSignal.aborted
                ? ownerSignal.reason
                : Error('The private project bridge did not start.'),
            );
          signal.addEventListener('abort', cancel, { once: true });
          if (signal.aborted) cancel();
        }),
      ]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  async startCollector(network) {
    const name = this.prefix + '-trace-' + this.collectors.size;
    const collector = {
      name,
      network,
      state: { network, status: 'starting', recoveries: 0 },
      attempts: 0,
    };
    this.collectors.set(network, collector);
    this.containers.push(name);
    await this.connectCollector(collector);
  }
  async connectCollector(collector) {
    const { name, network, state } = collector;
    const { proc, bridge } = await this.bridgeProcess(
      name,
      ['--network', this.networkIds.get(network), '-e', 'TRACECODE_COLLECTOR_ONLY=1'],
      0,
    );
    collector.proc = proc;
    await this.bridgeReady(bridge);
    if (proc.exitCode !== null || proc.signalCode !== null)
      throw Error('The private trace collector stopped during startup.');
    state.status = 'running';
    proc.once('close', () => {
      if (this.closing || this.session.signal.aborted) return;
      state.status = 'offline';
      this.session.log('Trace collection was interrupted on network ' + network + '.');
      if (!collector.repair && collector.attempts < 2) {
        collector.repair = this.recoverCollector(collector).finally(() => {
          collector.repair = null;
        });
      }
    });
  }
  async recoverCollector(collector) {
    while (collector.attempts < 2 && !this.closing && !this.session.signal.aborted) {
      collector.attempts++;
      collector.state.status = 'reconnecting';
      try {
        // Reuse the same private DNS identity. Only this run's telemetry helper
        // is replaced; application containers and network memberships stay live.
        await call(this.provider, ['rm', '-f', '-v', collector.name], {
          timeout: 10000,
          signal: this.session.signal,
        }).catch(() => {});
        await delay(200 * collector.attempts, undefined, { signal: this.session.signal });
        await this.connectCollector(collector);
        collector.state.recoveries++;
        this.session.log('Trace collection resumed on network ' + collector.network + '.');
        return;
      } catch (error) {
        if (this.closing || this.session.signal.aborted) return;
        collector.proc?.stdin.end();
        collector.proc?.kill();
        collector.state.status = 'offline';
        this.session.log(
          'Trace receiver could not reconnect on network ' + collector.network + '. ' + error.message,
        );
      }
    }
  }
  async startService(service, container) {
    try {
      await call(this.provider, ['start', container], { signal: this.session.signal });
    } catch (error) {
      throw await this.launchFailure(service, null, error);
    }
  }
  async launchFailure(service, port, error) {
    const signal = this.session.signal;
    if (signal.aborted || this.closing) return error;
    const container = this.prefix + '-' + service.toLowerCase();
    const options = { signal, timeout: 3500, maxBytes: 16384 };
    try {
      const format =
        '[{{json .State.Status}},{{json .State.ExitCode}},{{json .State.OOMKilled}},{{json .State.Error}}]';
      const parts = JSON.parse(
        (await call(this.provider, ['inspect', '--format', format, container], options)).toString(),
      );
      const state = { Status: parts[0], ExitCode: parts[1], OOMKilled: parts[2] };
      if (!['created', 'exited', 'dead'].includes(state.Status)) return error;
      let output = '';
      try {
        const tail = await call(this.provider, ['logs', '--tail', '12', container], {
          ...options,
          collectStatus: true,
        });
        if (tail.exitCode === 0) output = tail.stdout.toString() + '\n' + tail.stderr.toString();
      } catch {
        /* The engine can still report an exit after its logs are gone. */
      }
      const message = stoppedServiceMessage(
        service,
        port,
        state,
        String(error.message) + '\n' + String(parts[3] ?? '') + '\n' + output,
      );
      return message ? Error(message, { cause: error }) : error;
    } catch {
      return error;
    }
  }
  async privateBridge(service, port, primary, signal = this.session.signal) {
    const name = this.prefix + (primary ? '-bridge-' : '-http-') + randomBytes(5).toString('hex');
    const app = this.prefix + '-' + service.toLowerCase();
    this.containers.push(name);
    const { proc, bridge } = await this.bridgeProcess(
      name,
      [
        '--network',
        'container:' + app,
        ...(primary && !this.collectors.size ? [] : ['-e', 'TRACECODE_BRIDGE_HTTP_ONLY=1']),
      ],
      port,
    );
    try {
      await this.bridgeReady(bridge, signal);
      const httpReady = await waitForWeb({
        request: (method) => bridge.request(method, '/', {}, undefined, 'headers'),
        signal,
        description: 'Service ' + service + ' did not become ready on port ' + port + '.',
      });
      return { bridge, ready: httpReady, proc, name };
    } catch (error) {
      await this.releaseBridge({ proc, name });
      throw await this.launchFailure(service, port, error);
    }
  }
  async close() {
    this.closing = true;
    this.observeAbort?.abort();
    for (const child of this.children) {
      child.stdin?.end();
      child.kill();
    }
    await Promise.allSettled([
      this.earlyPrimary,
      this.observation,
      ...Array.from(this.collectors.values(), (c) => c.repair),
    ]);
    for (const name of this.containers.toReversed())
      await call(this.provider, ['rm', '-f', '-v', name], { timeout: 15000 }).catch(() => {});
    for (const v of this.volumes.values())
      await call(this.provider, ['volume', 'rm', v], { timeout: 10000 }).catch(() => {});
    for (const network of this.networkIds.values())
      await call(this.provider, ['network', 'rm', network], { timeout: 10000 }).catch(() => {});
    for (const tag of this.tags.toReversed())
      await call(this.provider, ['image', 'rm', tag], { timeout: 15000 }).catch(() => {});
  }
}
