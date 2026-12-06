import { builtProgram } from './build-entries.js';
import { exportLimit, decodeTraceBody, traceReply, traceError } from '../otlp-wire.js';
import { InputError } from '../otlp.js';
import { waitForWeb } from './web-readiness.js';
import { randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { command, childProcess } from './process.js';
import { localEngines } from './engine-providers.js';
export { localEngines } from './engine-providers.js';
import { distro } from './setup-engine.js';
import { nodeImage } from './versions.js';
import { workspaceTar } from './archive.js';
import { godotRecipe } from './game.js';
import { scanNpmTree, scanBuiltFiles } from './launch-scan.js';
import { fetchWheels, installWheels, wheelSetKey } from './python-wheels.js';
import { DisplayFeed } from './display.js';
import { jvmCommand } from './jvm.js';
import { sandboxCapacity, prepareLaunchDependencies } from '../reasoning/runtime-plan.js';

export const helperImage = 'node:24.12.0-bookworm-slim';
const common = [
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--pids-limit',
  '256',
  '--cpus',
  '2',
];
const tempfs = '/tmp:rw,exec,nosuid,nodev,size=768m,mode=1777';
const id = () => randomBytes(9).toString('hex');
export function engineUnavailable(reason, platform = process.platform) {
  const message =
    reason === 'unresponsive'
      ? 'The local sandbox service did not respond. Retry when the service is ready.'
      : reason === 'access'
        ? 'The local sandbox refused access. Check that your account can use the local engine, then retry.'
        : reason === 'startup'
          ? 'The installed TraceCode runner could not start its container service.'
          : platform === 'win32'
            ? 'A local Linux container engine is required. Set up the TraceCode runner or start Docker Engine.'
            : platform === 'darwin'
              ? 'Start Docker Desktop, Colima or OrbStack on this Mac, then retry the sandbox.'
              : 'Start a local Linux container engine and check that your account can use its socket.';
  return Object.assign(new Error(message), { engineIssue: { reason, message } });
}
export async function detectEngine({ wake = false, signal, only, fastProbe = false } = {}) {
  let dedicatedStartupFailed = false,
    unresponsive = false,
    accessDenied = false;
  for (const p of localEngines()) {
    if (only && p.key !== only) continue;
    if (p.program === 'wsl.exe') {
      let identified = false;
      try {
        const mark = await command(
          'wsl.exe',
          ['--distribution', distro, '--cd', '/', '--exec', 'cat', '/etc/tracecode-engine'],
          { timeout: fastProbe ? 3500 : wake ? 25000 : 6000, signal },
        );
        if (mark.toString().trim() !== 'tracecode-oci-engine-v1') continue;
        identified = true;
        if (wake)
          await command(
            'wsl.exe',
            [
              '--distribution',
              distro,
              '--cd',
              '/',
              '--user',
              'root',
              '--exec',
              'sh',
              '-c',
              'docker info >/dev/null 2>&1 || { nohup dockerd </dev/null >/var/log/tracecode-docker.log 2>&1 & for n in $(seq 1 25); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1; }',
            ],
            { signal, timeout: 35000 },
          );
      } catch (error) {
        signal?.throwIfAborted();
        if (/timed out/i.test(error.message)) unresponsive = true;
        if (/access.denied|permission denied|EACCES/i.test(error.message.replaceAll('\0', '')))
          accessDenied = true;
        if (wake && identified) dedicatedStartupFailed = true;
        continue;
      }
    }
    try {
      const osType = await command(p.program, [...p.prefix, 'info', '--format', '{{.OSType}}'], {
        timeout: 4500,
        signal,
      });
      if (osType.toString().trim() === 'linux') return p;
    } catch (error) {
      if (/timed out/i.test(error.message)) unresponsive = true;
      if (/access.denied|permission denied|EACCES/i.test(error.message)) accessDenied = true;
    }
  }
  signal?.throwIfAborted();
  throw engineUnavailable(
    dedicatedStartupFailed
      ? 'startup'
      : unresponsive
        ? 'unresponsive'
        : accessDenied
          ? 'access'
          : 'missing',
  );
}
export function call(p, args, opts) {
  return command(p.program, [...p.prefix, ...args], opts);
}
const inspectImage = (p, ref, signal) =>
  call(p, ['image', 'inspect', '--format', '{{.Id}}', ref], { signal }).then((b) =>
    b.toString().trim(),
  );
export async function image(p, ref, session) {
  try {
    return await inspectImage(p, ref, session.signal);
  } catch {}
  await call(p, ['pull', ref], {
    signal: session.signal,
    timeout: 600000,
    maxBytes: 12 * 1024 * 1024,
    onOutput: session.log,
  });
  return inspectImage(p, ref, session.signal);
}
async function kit(p, kind, session) {
  const base = await image(p, 'alpine:3.23', session);
  const packages =
    'build-base cmake ninja pkgconf' +
    (kind === 'display' ? ' libx11-dev sdl2-dev xvfb xdotool ffmpeg mesa-dri-gallium' : '');
  const recipe = 'FROM alpine:3.23\nRUN apk add --no-cache ' + packages + '\n';
  const ref =
    'tracecode/native-' +
    kind +
    ':' +
    createHash('sha256')
      .update(base + recipe)
      .digest('hex')
      .slice(0, 16);
  try {
    return await inspectImage(p, ref, session.signal);
  } catch {}
  await call(p, ['build', '--quiet', '--tag', ref, '-'], {
    input: recipe,
    signal: session.signal,
    timeout: 600000,
    maxBytes: 4 * 1024 * 1024,
    onOutput: session.log,
  });
  return inspectImage(p, ref, session.signal);
}
export class Bridge {
  constructor(proc, session) {
    this.proc = proc;
    this.pending = new Map();
    this.listeners = new Map();
    this.sockets = new Map();
    this.count = 0;
    this.ready = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    proc.stdin.on('error', () => {});
    proc.stderr.on('data', (b) => session.log(b.toString()));
    createInterface({ input: proc.stdout }).on('line', (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.socket) {
        const sock = this.sockets.get(m.id);
        if (!sock) return;
        if (m.socket === 'data' && sock.writableLength < 2 * 1024 * 1024)
          sock.write(Buffer.from(m.data, 'base64'));
        else sock.destroy();
        return;
      }
      if (m.ready) {
        this.resolve();
        return;
      }
      if (m.listening) {
        const { host, port } = m.listening;
        if (
          ['::1', '127.0.0.1'].includes(host) &&
          Number.isInteger(port) &&
          port > 0 &&
          port <= 65535 &&
          this.listeners.size < 16
        )
          this.listeners.set(JSON.stringify([host, port]), port);
        return;
      }
      if (m.exportTrace && Number.isSafeInteger(m.exportId) && m.exportId > 0) {
        const { type, encoding, body } = m.exportTrace;
        let reply;
        try {
          if (typeof body !== 'string' || body.length > 4 * Math.ceil(exportLimit / 3))
            throw new InputError('Trace export is too large.', 413);
          if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(body))
            throw new InputError('Invalid bridge export envelope.');
          const payload = decodeTraceBody(Buffer.from(body, 'base64'), type, encoding);
          const receipt = session.telemetry(payload);
          if (!receipt) throw new InputError('The project is closing.', 503);
          reply = traceReply(type, 200, receipt);
        } catch (error) {
          reply = traceError(type, error);
        }
        if (!proc.stdin.destroyed)
          proc.stdin.write(
            JSON.stringify({
              exportReply: m.exportId,
              status: reply.status,
              type: reply.type,
              body: reply.bytes.toString('base64'),
            }) + '\n',
          );
        return;
      }
      if (m.telemetry) {
        let ok = false;
        try {
          const receipt = session.telemetry(m.telemetry);
          ok = !!receipt && !receipt.partialSuccess;
        } catch {}
        if (Number.isSafeInteger(m.receipt) && !proc.stdin.destroyed)
          proc.stdin.write(JSON.stringify({ recorded: m.receipt, ok }) + '\n');
        return;
      }
      const waiter = this.pending.get(m.id);
      if (!waiter) return;
      this.pending.delete(m.id);
      clearTimeout(waiter.timer);
      if (m.error) waiter.reject(new Error(m.error));
      else waiter.resolve({ ...m, body: Buffer.from(m.body ?? '', 'base64') });
    });
    const end = () => {
      this.reject(new Error('The preview bridge stopped.'));
      for (const sock of this.sockets.values()) sock.destroy();
      this.sockets.clear();
      for (const w of this.pending.values()) {
        clearTimeout(w.timer);
        w.reject(new Error('Preview stopped.'));
      }
      this.pending.clear();
    };
    proc.once('error', end);
    proc.once('close', end);
  }
  upgrade(req, socket, head) {
    if (this.sockets.size >= 8 || this.proc.exitCode !== null) return socket.destroy();
    const id = ++this.count;
    this.sockets.set(id, socket);
    const send = (obj) => {
      if (!this.proc.stdin.destroyed) this.proc.stdin.write(JSON.stringify({ id, ...obj }) + '\n');
    };
    const headers = {};
    for (const k of [
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-protocol',
      'sec-websocket-extensions',
      'cookie',
    ])
      if (req.headers[k]) headers[k] = req.headers[k];
    send({ socket: 'open', path: req.url, headers, head: head.toString('base64') });
    socket.on('data', (buf) => {
      if (this.proc.stdin.writableLength > 2 * 1024 * 1024) socket.destroy();
      else send({ socket: 'data', data: buf.toString('base64') });
    });
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      this.sockets.delete(id);
      send({ socket: 'close' });
    });
  }
  async request(method, path, headers = {}, body, probe, headerTimeout = 25000) {
    if (this.pending.size >= 24 || this.proc.exitCode !== null)
      throw new Error('The preview is busy or stopped.');
    const id = ++this.count;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Preview request timed out.'));
      }, headerTimeout + 2000);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(
        JSON.stringify({
          id,
          method,
          path,
          headers,
          body: body?.toString('base64'),
          probe,
          ...(probe === 'headers' && { headerTimeout }),
        }) + '\n',
      );
    });
  }
}
export class ContainerRun {
  constructor(provider, snapshot, target, session) {
    this.provider = provider;
    this.snapshot = snapshot;
    this.target = target;
    this.session = session;
    this.name = 'tracecode-app-' + id();
    this.helper = 'tracecode-bridge-' + id();
    this.live = [];
  }
  execute(argv, opts = {}) {
    const { dir = this.cwd, ...options } = opts;
    return call(
      this.provider,
      ['exec', ...(options.input ? ['-i'] : []), '-w', dir, this.name, ...argv],
      { signal: this.session.signal, timeout: 300000, ...options },
    );
  }
  process(argv, dir = this.cwd) {
    const p = childProcess(this.provider.program, [
      ...this.provider.prefix,
      'exec',
      '-i',
      '-w',
      dir,
      this.name,
      ...argv,
    ]);
    p.stdin.on('error', () => {});
    this.live.push(p);
    return p;
  }
  async start() {
    const t = this.target,
      s = this.session,
      p = this.provider;
    s.phase('provisioning');
    let resolved = t.runtime?.tool === 'Node.js' ? await nodeImage(t.runtime, s.signal) : t.image;
    let imageId;
    if (t.godotVersion) {
      const arch = (await call(p, ['info', '--format', '{{.Architecture}}'], { signal: s.signal }))
        .toString()
        .trim();
      const recipe = await godotRecipe(t.godotVersion, arch, s.signal),
        ref = 'tracecode/godot:' + createHash('sha256').update(recipe).digest('hex').slice(0, 16);
      try {
        imageId = await inspectImage(p, ref, s.signal);
      } catch {
        await call(p, ['build', '--quiet', '-t', ref, '-'], {
          input: recipe,
          signal: s.signal,
          timeout: 600000,
          maxBytes: 12 * 1024 * 1024,
          onOutput: s.log,
        });
        imageId = await inspectImage(p, ref, s.signal);
      }
    } else if (
      t.composer ||
      t.wheelRequirements?.some((n) => /^(?:lightgbm|xgboost(?:-cpu)?)(?=$|[^a-z0-9-])/i.test(n))
    ) {
      const base = await image(p, resolved, s);
      const composerImage = t.composer ? await image(p, 'composer:2', s) : '';
      const recipe =
        'FROM ' +
        resolved +
        '\n' +
        (t.composer ? 'COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer\n' : '') +
        'RUN apt-get update && apt-get install -y --no-install-recommends ' +
        (t.composer ? 'unzip' : 'libgomp1') +
        ' && rm -rf /var/lib/apt/lists/*\n';
      const ref =
        'tracecode/' +
        (t.composer ? 'php-composer' : 'python-openmp') +
        ':' +
        createHash('sha256')
          .update(base + composerImage + recipe)
          .digest('hex')
          .slice(0, 16);
      try {
        imageId = await inspectImage(p, ref, s.signal);
      } catch {
        await call(p, ['build', '--quiet', '-t', ref, '-'], {
          input: recipe,
          signal: s.signal,
          timeout: 600000,
          onOutput: s.log,
        });
        imageId = await inspectImage(p, ref, s.signal);
      }
    } else if (t.nativeKit) imageId = await kit(p, t.nativeKit, s);
    else {
      try {
        imageId = await image(p, resolved, s);
      } catch (error) {
        s.signal.throwIfAborted();
        if (!t.runtime?.declaredFallback) throw error;
        const alternative = await nodeImage(t.runtime.declaredFallback, s.signal);
        if (alternative === resolved) throw error;
        s.log(
          'The recommended interpreter image is unavailable. Using the project-declared compatible image.',
        );
        resolved = alternative;
        imageId = await image(p, resolved, s);
      }
    }
    const web = ['web', 'game'].includes(t.view);
    const capacity = sandboxCapacity(this.snapshot, t);
    const bridgeId = web ? await image(p, helperImage, s) : null;
    const wheelInstall = Boolean(t.wheelRequirements?.length);
    const largeWheels = t.wheelRequirements?.some((n) =>
      /^(?:xgboost(?:-cpu)?|catboost|lightgbm|scikit-learn|opencv-python-headless)(?=$|[^a-z0-9-])/i.test(
        n,
      ),
    );
    const wheelKey = wheelInstall ? wheelSetKey(imageId, t.wheelRequirements) : null;
    const network =
      t.install.length || t.onlineBuild || (wheelInstall && this.snapshot.wheelCache?.key !== wheelKey)
        ? 'bridge'
        : 'none';
    this.cwd = '/work' + (t.dir ? '/' + t.dir : '');
    let uid = '1000',
      gid = '1000',
      home = '/tmp/home',
      homeMount = [];
    if (resolved?.startsWith('mcr.microsoft.com/dotnet/sdk:')) {
      const passwd = (
        await call(
          p,
          [
            'run',
            '--rm',
            '--network',
            'none',
            '--read-only',
            '--cap-drop',
            'ALL',
            '--entrypoint',
            'getent',
            imageId,
            'passwd',
            'app',
          ],
          { signal: s.signal },
        )
      )
        .toString()
        .trim()
        .split(':');
      if (
        !/^[1-9]\d*$/.test(passwd[2]) ||
        !/^\d+$/.test(passwd[3]) ||
        !/^\/home\/[\w-]+$/.test(passwd[5])
      )
        throw new Error('The selected SDK image needs a configured non-root application user.');
      [uid, gid] = passwd.slice(2, 4);
      home = passwd[5];
      homeMount = [
        '--tmpfs',
        home + ':rw,exec,nosuid,nodev,size=256m,uid=' + uid + ',gid=' + gid + ',mode=0700',
      ];
    }
    const env = {
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      PORT: String(t.port ?? 8000),
      HOST: '127.0.0.1',
      ...(s.serviceName && { TRACECODE_STUDIO_SERVICE: s.serviceName }),
      PYTHONPATH: '/tmp/tc-python',
      PIP_DISABLE_PIP_VERSION_CHECK: '1',
      GOPATH: '/tmp/go',
      GOCACHE: '/tmp/go-cache',
      CARGO_HOME: '/tmp/cargo',
      DOTNET_CLI_HOME: '/tmp/dotnet',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      ASPNETCORE_URLS: 'http://127.0.0.1:' + String(t.port ?? 8080),
      DISPLAY: ':99',
      GODOT_SILENCE_ROOT_WARNING: '1',
    };
    if (t.framework === 'Flet')
      Object.assign(env, {
        FLET_FORCE_WEB_SERVER: 'true',
        FLET_SERVER_IP: '127.0.0.1',
        FLET_SERVER_PORT: String(t.port),
        FLET_WEB_NO_CDN: 'true',
      });
    env.BUNDLE_PATH = '/tmp/vendor/bundle';
    env.BUNDLE_FROZEN = this.snapshot.files.has((t.dir ? t.dir + '/' : '') + 'Gemfile.lock')
      ? 'true'
      : 'false';
    env.COMPOSER_HOME = '/tmp/home/.composer';
    env.HOME = home;
    if (t.run?.[0]?.startsWith('/tmp/tc-tools/node_modules/.bin/'))
      env.PATH =
        '/tmp/tc-tools/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    env.MAVEN_OPTS = '-Dmaven.repo.local=/tmp/tc-m2 -Duser.home=' + home;
    env.MAVEN_USER_HOME = '/tmp/tc-maven';
    env.GRADLE_USER_HOME = '/tmp/tc-gradle';
    env.POETRY_VIRTUALENVS_IN_PROJECT = 'true';
    env.PIPENV_VENV_IN_PROJECT = '1';
    env.PIPENV_IGNORE_VIRTUALENVS = '1';
    await call(
      p,
      [
        'create',
        '--name',
        this.name,
        '--label',
        'org.tracecode.sandbox=1',
        '--label',
        'org.tracecode.session=' + this.snapshot.lease.id,
        '--network',
        network,
        ...common,
        '--memory',
        Math.max(largeWheels ? 3600 : 0, capacity.memoryMiB) + 'm',
        '--read-only',
        '--user',
        uid + ':' + gid,
        '--tmpfs',
        largeWheels ? tempfs.replace('768m', '3000m') : tempfs,
        ...homeMount,
        '--tmpfs',
        '/work:rw,exec,nosuid,nodev,size=' +
          capacity.workMiB +
          'm,uid=' +
          uid +
          ',gid=' +
          gid +
          ',mode=0700',
        ...Object.entries(env).flatMap(([k, v]) => ['-e', k + '=' + v]),
        '--entrypoint',
        '/bin/sh',
        imageId,
        '-c',
        'exec sleep 86400',
      ],
      { signal: s.signal },
    );
    await call(p, ['start', this.name], { signal: s.signal });
    await call(p, ['exec', this.name, 'mkdir', '-p', '/tmp/home'], { signal: s.signal });
    s.resolved = { image: resolved ?? t.image, imageId };
    const isolate = async () => {
      if (network === 'bridge')
        await call(p, ['network', 'disconnect', 'bridge', this.name], { signal: s.signal });
      const nets = JSON.parse(
        (
          await call(p, ['inspect', '--format', '{{json .NetworkSettings.Networks}}', this.name], {
            signal: s.signal,
          })
        ).toString(),
      );
      if (Object.keys(nets ?? {}).some((k) => k !== 'none'))
        throw new Error('Could not isolate the runtime network.');
      s.resolved.network = 'loopback only';
    };
    const rows = wheelInstall ? await fetchWheels(this, t.wheelRequirements, wheelKey) : [];
    if (wheelInstall) {
      await isolate();
      await installWheels(this, rows);
    }
    s.phase('preparing');
    const stageSource = (manifestsOnly) =>
      call(p, ['exec', '-i', '-w', '/work', this.name, 'tar', '-xf', '-'], {
        signal: s.signal,
        timeout: capacity.importMs,
        input: workspaceTar(this.snapshot, { ...t, manifestsOnly, signal: s.signal }),
      });
    await stageSource(!!t.offlineInstall);
    if (t.probe.length)
      s.resolved.version = (await this.execute(t.probe)).toString().trim().split('\n')[0];
    const installDir = t.installDir === undefined ? this.cwd : path.posix.join('/work', t.installDir);
    for (const step of t.install) {
      s.phase('installing');
      s.log('$ ' + step.join(' '));
      await this.execute(step, {
        dir: installDir,
        timeout: capacity.commandMs,
        onOutput: s.log,
        maxBytes: 12 * 1024 * 1024,
      });
      if (step.includes('/tmp/tc-tools')) await scanNpmTree(this, '/tmp/tc-tools');
    }
    if (!wheelInstall && !t.onlineBuild) await isolate();
    if (t.offlineInstall) {
      if (t.npmRebuild) await scanNpmTree(this, installDir);
      else await scanBuiltFiles(this, 'downloaded JavaScript dependencies');
      await stageSource(false);
      s.phase('building');
      await this.execute(t.offlineInstall, {
        dir: installDir,
        onOutput: s.log,
        maxBytes: 12 * 1024 * 1024,
      });
    } else if (t.install.length && !wheelInstall) await scanBuiltFiles(this, 'prepared dependencies');
    if (t.cmake)
      await this.execute([
        'sh',
        '-c',
        'mkdir -p /tmp/tc-build/.cmake/api/v1/query && touch /tmp/tc-build/.cmake/api/v1/query/codemodel-v2',
      ]);
    if (t.prerequisites?.length) {
      if (s.resolved.network !== 'loopback only')
        throw Error('The sandbox must be disconnected before building project prerequisites.');
      await prepareLaunchDependencies(
        t,
        (argv, dir, build) =>
          this.execute(argv, {
            dir,
            timeout: capacity.commandMs,
            ...(build && { onOutput: s.log, maxBytes: 12 * 1024 * 1024 }),
          }),
        (step) => {
          s.phase('building');
          s.log(step.reason + ' · ' + step.source + ' · ' + step.argv.join(' '));
        },
      );
    }
    for (const step of t.build) {
      s.phase('building');
      s.log('$ ' + step.join(' '));
      await this.execute(step, { onOutput: s.log, maxBytes: 12 * 1024 * 1024 });
    }
    if (t.buildTool)
      s.resolved.buildTool = (await this.execute(t.buildTool)).toString().trim().slice(0, 600);
    if (t.onlineBuild) await isolate();
    if (t.build.length || t.offlineInstall || t.prerequisites?.length)
      await scanBuiltFiles(
        this,
        t.offlineInstall ? 'offline lifecycle and build output' : 'sandbox build output',
      );
    if (t.adapter === 'duckdb') return;
    let argv = t.jvm ? await jvmCommand(this, t) : t.run;
    if (t.cmake) {
      const list = (await this.execute(['ls', '/tmp/tc-build/.cmake/api/v1/reply']))
        .toString()
        .trim()
        .split(/\s+/);
      const artifacts = [];
      for (const f of list.filter((n) => /^target-.*\.json$/.test(n)).slice(0, 200)) {
        const m = JSON.parse(
          (await this.execute(['cat', '/tmp/tc-build/.cmake/api/v1/reply/' + f])).toString(),
        );
        if (m.type === 'EXECUTABLE' && m.artifacts?.[0])
          artifacts.push({
            name: m.name,
            path: path.posix.resolve('/tmp/tc-build', m.artifacts[0].path),
          });
      }
      argv = [await builtProgram(s, artifacts)];
    }
    if (web) {
      const code = await readFile(new URL('./guest/bridge.cjs', import.meta.url), 'utf8');
      const proc = childProcess(p.program, [
        ...p.prefix,
        'run',
        '--rm',
        '-i',
        '--name',
        this.helper,
        '--label',
        'org.tracecode.session=' + this.snapshot.lease.id,
        '--network',
        'container:' + this.name,
        ...common,
        '--memory',
        '256m',
        '--read-only',
        '--user',
        '1000:1000',
        '--entrypoint',
        'node',
        bridgeId,
        '-e',
        code,
        String(t.port),
      ]);
      this.live.push(proc);
      this.bridge = new Bridge(proc, s);
      await Promise.race([
        this.bridge.ready,
        delay(18000, undefined, { signal: s.signal, ref: false }).then(() => {
          throw new Error('The preview bridge could not start.');
        }),
      ]);
    }
    if (t.view === 'native-game') {
      await this.execute([
        'sh',
        '-c',
        'Xvfb :99 -screen 0 960x540x24 -nolisten tcp >/tmp/display.log 2>&1 & for i in $(seq 1 40); do xdpyinfo -display :99 >/dev/null 2>&1 || test -S /tmp/.X11-unix/X99 && exit 0; sleep .1; done; exit 1',
      ]);
      const video = this.process([
        'ffmpeg',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'x11grab',
        '-framerate',
        '15',
        '-video_size',
        '960x540',
        '-i',
        ':99',
        '-an',
        '-threads',
        '1',
        '-c:v',
        'mjpeg',
        '-q:v',
        '5',
        '-f',
        'mpjpeg',
        'pipe:1',
      ]);
      this.display = new DisplayFeed(video);
      await this.display.frame();
    }
    s.phase('starting');
    s.log('$ ' + argv.join(' '));
    const envArgs = t.nodeProbe
      ? [
          'env',
          'NODE_OPTIONS=--require=/work/.tracecode/probe.cjs',
          'TRACECODE_STUDIO_OBSERVE_PORT=' + (t.observePort ? '1' : '0'),
          ...argv,
        ]
      : argv;
    const pythonTrace = ['Flask', 'FastAPI', 'Django'].includes(t.framework) || t.legacyFlet;
    const pythonPaths = [
      ...(pythonTrace ? ['/work/.tracecode/python'] : []),
      ...(t.pythonPath ? [t.pythonPath] : []),
      '/tmp/tc-python',
    ];
    const launchArgs =
      pythonTrace || t.pythonPath
        ? [
            'env',
            'PYTHONPATH=' + pythonPaths.join(':'),
            ...(pythonTrace ? ['TRACECODE_PYTHON_FRAMEWORK=' + t.framework] : []),
            ...envArgs,
          ]
        : envArgs;
    const proc = this.process(
      web
        ? [
            'env',
            'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces',
            'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf',
            ...launchArgs,
          ]
        : launchArgs,
    );
    this.app = proc;
    proc.stdout.on('data', (b) => s.log(b.toString()));
    proc.stderr.on('data', (b) => s.log(b.toString()));
    proc.once('error', (e) => s.fail(e));
    proc.once('close', (code) => {
      if (!s.signal.aborted) {
        s.exitCode = code;
        if (code === 0) s.phase('completed');
        else s.fail(new Error('Application exited with code ' + code + '.'), 'process');
      }
    });
    if (web) {
      let port = t.port;
      const ready = await waitForWeb({
        signal: s.signal,
        timeout: capacity.readyMs,
        description:
          'The app did not become ready on port ' +
          (t.port ?? 8080) +
          '. Check its output or set the expected port in a project recipe.',
        before: () => {
          if (proc.exitCode !== null)
            throw Error('The web application exited before it accepted requests.');
        },
        request: async (method) => {
          if (t.observePort && this.bridge.listeners.size) {
            const entries = [...this.bridge.listeners.entries()];
            const match =
              entries.find(([, p]) => p === t.port) ?? (entries.length === 1 ? entries[0] : null);
            if (!match) throw Error('Multiple HTTP listeners were reported');
            this.bridge.proc.stdin.write(JSON.stringify({ useListener: match[0] }) + '\n');
            port = match[1];
          }
          return this.bridge.request(
            method,
            '/',
            {},
            undefined,
            'headers',
            capacity.readyMs === 30000 ? 25000 : capacity.readyMs - 5000,
          );
        },
      });
      Object.assign(s.resolved, { port, entryStatus: ready.status, entryMethod: ready.method });
    } else if (proc.exitCode === null) s.phase('running');
  }
  async frame() {
    return this.display.frame();
  }
  async control(event) {
    if (
      event.type === 'pointer' &&
      Number.isInteger(event.x) &&
      Number.isInteger(event.y) &&
      event.x >= 0 &&
      event.x < 960 &&
      event.y >= 0 &&
      event.y < 540
    )
      return this.execute(['xdotool', 'mousemove', String(event.x), String(event.y), 'click', '1']);
    const keys = {
      ArrowLeft: 'Left',
      ArrowRight: 'Right',
      ArrowUp: 'Up',
      ArrowDown: 'Down',
      ' ': 'space',
      Enter: 'Return',
      Escape: 'Escape',
      w: 'w',
      a: 'a',
      s: 's',
      d: 'd',
    };
    if (['keydown', 'keyup'].includes(event.type) && Object.hasOwn(keys, event.key))
      return this.execute(['xdotool', event.type, keys[event.key]]);
    throw new Error('Unsupported game input.');
  }
  async close() {
    this.display?.close();
    for (const p of this.live) {
      p.stdin?.end();
      p.kill();
    }
    await Promise.all(
      [this.helper, this.name].map((n) =>
        call(this.provider, ['rm', '-f', '-v', n], { timeout: 12000 }).catch(() => {}),
      ),
    );
  }
}
