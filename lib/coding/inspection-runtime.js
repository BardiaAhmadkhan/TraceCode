import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { executableName } from './verification-programs.js';
import { PassThrough } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { allocateLease } from '../studio/leases.js';
import { detectEngine, call } from '../studio/engine.js';
import { TerminalPrivacy, terminalExcerpt } from '../security/terminal-text.js';

export const verifierImage =
  'node@sha256:7326fb2dbdce998edd72140946851be64ef4a643e8715e138ca467e8e9d92c99';
const goVerifier = 'golang@sha256:32096e84705b30bb39cc9c65ef2896efacc4268203b7876049847763cefc934d';
const pythonVerifier = 'python@sha256:593bd06efe90efa80dc4eee3948be7c0fde4134606dd40d8dd8dbcade98e669c';
export function verificationImageRef(files, names) {
  names = names.map(executableName);
  const langs = new Set(names);
  if (langs.has('go') && files?.some((f) => /(^|\/)go\.mod$/.test(f))) return goVerifier;
  if (
    names.some((n) => /^(?:python(?:3(?:\.\d+)?)?|pytest)$/.test(n)) &&
    files?.some((f) => /\.py$/.test(f))
  )
    return pythonVerifier;
  if (
    names.some((n) => ['c++', 'g++', 'gcc', 'cc', 'clang', 'clang++'].includes(n)) &&
    files?.some((f) => /\.(c|cc|cpp|cxx)$/.test(f))
  )
    return goVerifier;
  return null;
}
export async function installedVerificationImage(ref, signal) {
  if (![goVerifier, pythonVerifier].includes(ref)) return null;
  const engine = await detectEngine({ wake: true, signal });
  const bytes = await call(engine, ['image', 'inspect', '--format', '{{.Id}}', ref], {
    signal,
    timeout: 10000,
  }).catch(() => null);
  signal.throwIfAborted();
  const id = bytes?.toString().trim();
  return immutable.test(id ?? '') ? id : null;
}
const guest = new URL('./verification-guest.cjs', import.meta.url);
const immutable = /^sha256:[0-9a-f]{64}$/;
const stableDir = (p) =>
  p.length <= 180 &&
  /^\/(?:usr|opt|bin|sbin|lib|lib64)(?:\/[A-Za-z0-9._+-]+)*$/.test(p) &&
  path.posix.normalize(p) === p;
async function withResource(engine, signal, fn) {
  const lease = await allocateLease();
  try {
    await lease.engine(engine);
    signal.throwIfAborted();
    const id = 'tracecode-inspect-' + randomBytes(10).toString('hex');
    return await fn(
      [
        '--name',
        id,
        '--label',
        'org.tracecode.sandbox=1',
        '--label',
        'org.tracecode.session=' + lease.id,
      ],
      id,
    );
  } finally {
    await lease.release();
  }
}
function missingImage(error) {
  if (
    /no such image|unable to find image|image.*not found|pull access denied/i.test(
      String(error.message),
    )
  ) {
    const missing = Error('The pinned verification runtime is not available on this computer.');
    missing.code = 'TC_VERIFIER_MISSING';
    throw missing;
  }
  throw error;
}
export async function prepareVerifier(signal) {
  const engine = await detectEngine({ wake: true, signal });
  await call(engine, ['pull', verifierImage], { signal, timeout: 180000, maxBytes: 4 * 1024 * 1024 });
  const digest = (
    await call(engine, ['image', 'inspect', '--format', '{{.Id}}', verifierImage], { signal })
  )
    .toString()
    .trim();
  if (!immutable.test(digest))
    throw Error('The downloaded verification runtime could not be verified.');
}
const restricted = [
  '--pull',
  'never',
  '--network',
  'none',
  '--read-only',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--user',
  '65534:65534',
  '--pids-limit',
  '24',
  '--cpus',
  '0.5',
  '--memory',
  '128m',
  '--memory-swap',
  '128m',
  '--ulimit',
  'nofile=64:64',
  '--log-driver',
  'none',
];
async function sealed(engine, spec, signal) {
  const code = spec.syntaxOnly ? null : await readFile(guest, 'utf8');
  return withResource(engine, signal, async (labels) => {
    if (spec.syntaxOnly) {
      const diag = await call(
        engine,
        [
          'run',
          '--rm',
          '-i',
          ...labels,
          ...restricted,
          '--entrypoint',
          '/usr/local/bin/node',
          verifierImage,
          '--permission',
          '--no-addons',
          '--check',
          ...(spec.moduleType ? ['--input-type=' + spec.moduleType] : []),
          '-',
        ],
        { input: spec.code, signal, timeout: 12000, maxBytes: 8000, collectStatus: true },
      );
      if (!diag.exitCode) return { ok: true, output: 'Syntax check passed.' };
      const privacy = new TerminalPrivacy();
      privacy.learn(spec.code);
      const detail = privacy.text(diag.stderr.toString('utf8'));
      if (detail.includes('SyntaxError:'))
        return {
          ok: false,
          output: terminalExcerpt(detail.split('SyntaxError:').at(-1).split('\n')[0].trim(), 500),
        };
      missingImage(Error(detail));
    }
    const raw = await call(
      engine,
      [
        'run',
        '--rm',
        '-i',
        ...labels,
        ...restricted,
        '--entrypoint',
        '/usr/local/bin/node',
        verifierImage,
        '--permission',
        ...(spec.names
          ? ['/usr/local/bin', '/usr/local/sbin', '/usr/bin', '/usr/sbin', '/bin', '/sbin'].map(
              (dir) => '--allow-fs-read=' + dir,
            )
          : []),
        '--no-addons',
        '--max-old-space-size=48',
        '-e',
        code,
      ],
      { signal, input: JSON.stringify(spec), timeout: 12000, maxBytes: 100000 },
    );
    const result = JSON.parse(raw.toString());
    if (!result.ok)
      return { status: 'failed', output: new TerminalPrivacy().text(result.error), exitCode: 1 };
    return result;
  }).catch(missingImage);
}

// Docker answers HEAD from a stopped container. No executable, entrypoint or
// initialization script from a project image is invoked to discover its tools.
async function fileStats(engine, api, name, paths, signal) {
  if (!paths.length) return new Map();
  const query = paths
    .map(
      (p, i) =>
        'HEAD /v' +
        api +
        '/containers/' +
        name +
        '/archive?path=' +
        encodeURIComponent(p) +
        ' HTTP/1.1\r\nHost: localhost\r\nConnection: ' +
        (i === paths.length - 1 ? 'close' : 'keep-alive') +
        '\r\n\r\n',
    )
    .join('');
  // Closing stdin immediately cancels in-flight stat requests on some engines.
  // Keep the local tunnel open until the last complete HEAD response arrives.
  const input = new PassThrough();
  input.write(query);
  let raw,
    remainder = '',
    received = 0;
  try {
    raw = await call(engine, ['system', 'dial-stdio'], {
      signal,
      input,
      timeout: 15000,
      maxBytes: 512 * 1024,
      onOutput(chunk) {
        const headers = (remainder + chunk).split('\r\n\r\n');
        remainder = headers.pop();
        received += headers.length;
        if (received >= paths.length) input.end();
      },
    });
  } finally {
    input.destroy();
  }

  const records = raw.toString('latin1').split('\r\n\r\n');
  if (records.pop() !== '' || records.length !== paths.length)
    throw Error('The local engine did not return a complete tool inventory.');
  return new Map(
    records.map((head, i) => {
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1];
      if (status === '404') return [paths[i], null];
      const header = /^X-Docker-Container-Path-Stat:\s*([A-Za-z0-9+/=]+)\s*$/im.exec(head);
      if (status !== '200' || !header)
        throw Error(
          'Tool availability could not be established from this image (HTTP ' +
            (status ?? 'unknown') +
            ').',
        );
      return [paths[i], JSON.parse(Buffer.from(header[1], 'base64').toString('utf8'))];
    }),
  );
}
async function imageTools(engine, ref, names, signal) {
  const env =
    JSON.parse(
      (
        await call(engine, ['image', 'inspect', '--format', '{{json .Config.Env}}', ref], { signal })
      ).toString(),
    ) ?? [];
  const search =
    env.findLast((s) => s.startsWith('PATH='))?.slice(5) ??
    '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const dirs = [...new Set(search.split(':'))];
  // The official Go image adds its package binary directory to PATH.
  let goPath = false;
  if (dirs.includes('/go/bin')) {
    const pinned = await call(engine, ['image', 'inspect', '--format', '{{.Id}}', goVerifier], {
      signal,
    }).catch(() => null);
    signal.throwIfAborted();
    goPath = pinned?.toString().trim() === ref;
  }
  const inspectedPath = (p) => stableDir(p) || (goPath && /^\/go\/bin(?:\/[\w.-]+)?$/.test(p));
  if (dirs.length > 12 || !dirs.every(inspectedPath))
    throw Error(
      'This image has a custom executable search path. Its tool availability could not be verified.',
    );
  return withResource(engine, signal, async (labels, name) => {
    await call(engine, ['create', ...labels, ...restricted, '--entrypoint', '/bin/true', ref], {
      signal,
    });
    const api = (await call(engine, ['version', '--format', '{{.Server.APIVersion}}'], { signal }))
      .toString()
      .trim();
    if (!/^1\.\d{1,3}$/.test(api)) throw Error('The local engine reported an unsupported API version.');
    const paths = names.flatMap((n) => dirs.map((d) => d + '/' + n)),
      all = new Map();
    const prefixes = (file) => {
      const segments = file.split('/').filter(Boolean);
      return ['/', ...segments.map((_, index) => '/' + segments.slice(0, index + 1).join('/'))];
    };
    let pending = [...new Set(paths.flatMap(prefixes))];
    for (let depth = 0; pending.length && depth < 7; depth++) {
      const stats = await fileStats(engine, api, name, pending, signal);
      const next = new Set();
      for (const [f, s] of stats) {
        all.set(f, s);
        if (s?.linkTarget) {
          const to = path.posix.resolve(path.posix.dirname(f), s.linkTarget);
          if (!inspectedPath(to))
            throw Error('A tool path resolves outside the inspected system directories.');
          for (const part of prefixes(to)) if (!all.has(part)) next.add(part);
        }
      }
      pending = [...next].filter((p) => !all.has(p));
    }
    function accessible(file, directory, trail = new Set()) {
      const key = (directory ? 'd:' : 'f:') + file;
      if (trail.has(key) || !all.has(file) || trail.size > 40)
        throw Error('The image has an unresolved executable path.');
      const stat = all.get(file);
      if (!stat) return false;
      const branch = new Set(trail).add(key);
      if (file !== '/' && !accessible(path.posix.dirname(file), true, branch)) return false;
      if (stat.linkTarget)
        return accessible(
          path.posix.resolve(path.posix.dirname(file), stat.linkTarget),
          directory,
          branch,
        );
      if (!Number.isSafeInteger(stat.mode)) throw Error('File permissions are unavailable.');
      const correctType = directory ? !!(stat.mode & 0x80000000) : stat.mode >>> 12 === 0;
      if (!correctType) return false;
      if (!(stat.mode & 1) && stat.mode & 0o110)
        throw Error('The image does not expose enough ownership information to verify this path.');
      return !!(stat.mode & 1);
    }
    return {
      basis: 'stopped-image metadata',
      tools: names.map((n) => ({
        name: n,
        paths: dirs.map((d) => d + '/' + n).filter((file) => accessible(file, false)),
      })),
    };
  });
}
export async function inspectTools(names, imageId, signal) {
  const engine = await detectEngine({ wake: true, signal });
  if (imageId && !immutable.test(imageId))
    throw Error('The current project runtime has no verified image identity.');
  if (immutable.test(imageId ?? '')) {
    const pinned = await call(engine, ['image', 'inspect', '--format', '{{.Id}}', verifierImage], {
      signal,
    }).catch(() => null);
    signal.throwIfAborted();
    if (imageId !== pinned?.toString().trim()) return imageTools(engine, imageId, names, signal);
  }
  const result = await sealed(engine, { names }, signal);
  if (!result.tools) throw Error('The offline verifier could not inspect its tool paths.');
  return { basis: 'offline runtime', tools: result.tools, nodeVersion: result.nodeVersion };
}
export async function localCommandImage(engine, imageId, signal) {
  if (imageId != null) {
    if (!immutable.test(imageId))
      throw Error('The selected project runtime has no immutable image identity.');
    return imageId;
  }
  const result = await call(engine, ['image', 'inspect', '--format', '{{.Id}}', verifierImage], {
    signal,
    timeout: 12000,
  }).catch(missingImage);
  const id = result.toString().trim();
  if (!immutable.test(id)) throw Error('Could not verify the local command runtime identity.');
  return id;
}
export async function verifyOffline(plan, imageId, signal, privacy = new TerminalPrivacy()) {
  const engine = await detectEngine({ wake: true, signal });
  if (imageId) {
    const pinned = await call(engine, ['image', 'inspect', '--format', '{{.Id}}', verifierImage], {
      signal,
    });
    if (!immutable.test(imageId) || pinned.toString().trim() !== imageId)
      return {
        status: 'different_runtime',
        message:
          'The project uses a different runtime. Use verify_javascript for an explicitly isolated Node 24.12.0 simulation, or propose a project-runtime command for review.',
      };
  }
  privacy.learn(plan.code);
  for (const [, body] of plan.files ?? []) privacy.learn(body);
  const res = await sealed(engine, plan, signal);
  return {
    status: res.ok ? 'completed' : 'failed',
    exitCode: res.ok ? 0 : 1,
    output: terminalExcerpt(privacy.text(res.output ?? '')),
    runtime: 'Node 24.12.0 · isolated verification',
  };
}
