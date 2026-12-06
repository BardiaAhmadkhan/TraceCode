import { connectionsOf } from '../studio/project-endpoints.js';
import path from 'node:path';
import { maskedText } from '../security/credentials.js';

const MiB = 1024 * 1024;
const round = (n, unit) => Math.ceil(n / unit) * unit;
export function sandboxCapacity(snapshot, target, commandCopy = false) {
  const source = Math.ceil((snapshot.total ?? 0) / MiB);
  if (commandCopy) {
    const work = Math.min(1664, Math.max(384, round(source + 128, 64)));
    return {
      workMiB: work,
      memoryMiB: Math.max(768, work + 384),
      importMs: source > 256 ? 240000 : 90000,
    };
  }
  const wheels = target.wheelRequirements?.some((n) =>
    /^(?:xgboost(?:-cpu)?|catboost|lightgbm|scikit-learn|opencv-python-headless)(?=$|[^a-z0-9-])/i.test(
      n,
    ),
  );
  const minimumMemory = wheels ? 3600 : 1400;
  const packages = target.packageGraph?.lockedPackages ?? 0;
  const large = source > 192 || packages >= 180 || (snapshot.files?.size ?? 0) > 4000;
  if (!large)
    return {
      workMiB: 1100,
      memoryMiB: minimumMemory,
      readyMs: 30000,
      commandMs: 300000,
      importMs: 120000,
    };
  // tmpfs limits are ceilings. Reserve space separately for source, dependencies,
  // compiler output, and the running process; never derive an unbounded host allocation.
  const installs = target.install?.length > 0;
  const dependency = installs ? Math.min(1700, Math.max(512, packages * 1.3)) : 128;
  const work = Math.min(3584, Math.max(1100, round(source + dependency + 256, 128)));
  return {
    workMiB: work,
    memoryMiB: Math.min(
      6144,
      Math.max(minimumMemory, 2048, round(work + (installs ? 1536 : 768), 128)),
    ),
    readyMs: 120000,
    commandMs: 600000,
    importMs: 240000,
  };
}

export async function prepareLaunchDependencies(target, execute, progress) {
  for (const step of target.prerequisites ?? []) {
    const directory = path.posix.join('/work', step.dir);
    if (step.outputs.length) {
      const groups = step.alternatives ?? step.outputs.map((file) => [file]);
      const probe = [
        'node',
        '-e',
        'const fs=require("node:fs");const [groups,type]=process.argv.slice(1);process.stdout.write(String(JSON.parse(groups).every(paths=>paths.some(p=>{const st=fs.statSync(p,{throwIfNoEntry:false});return type==="directory"?st?.isDirectory()&&fs.readdirSync(p).length>0:st?.isFile()}))))',
        '--',
        JSON.stringify(groups),
        step.directoryOutput ? 'directory' : 'file',
      ];
      const state = (await execute(probe, directory)).toString().trim();
      if (state === 'true') continue;
      if (state !== 'false')
        throw Error('The sandbox could not verify generated entries for ' + step.source + '.');
    }
    progress?.(step);
    try {
      await execute(step.argv, directory, true);
    } catch (error) {
      throw new Error(step.reason + ' (' + step.source + '): ' + error.message, { cause: error });
    }
  }
}

// Summaries cross the assistant boundary. Project-authored command arguments can
// contain configuration values; expose declared executables and evidence, never their payloads.
export function runtimePlan(target, observed, snapshot, forChat = false) {
  if (!target) return { status: 'unavailable', message: 'No runtime target was identified.' };
  const dir = target.dir || '.',
    installDir = target.installDir ?? target.dir;
  const text = (v) =>
    maskedText(String(v ?? ''))
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .slice(0, 240);
  function step(phase, argv, where, source, extra = {}) {
    const base = path.posix.basename(String(argv[0] ?? ''));
    const manager = ['npm', 'pnpm', 'yarn'].includes(base);
    let command = /^[a-zA-Z0-9_+.-]+$/.test(base) ? base : 'project command';
    if (
      target.kind !== 'Custom runtime' &&
      manager &&
      ['ci', 'install', 'rebuild', 'run'].includes(argv[1])
    ) {
      command += ' ' + argv[1];
      if (argv[1] === 'run' && /^[A-Za-z0-9:_-]{1,75}$/.test(argv[2] ?? '')) command += ' ' + argv[2];
    }
    return {
      phase,
      directory: text(where || '.'),
      command,
      source: text(source || target.entry),
      ...extra,
    };
  }
  const steps = [
    ...(target.install ?? []).map((a) => step('install', a, installDir, target.packageGraph?.lock)),
    ...(target.offlineInstall
      ? [step('offline lifecycle', target.offlineInstall, installDir, target.packageGraph?.lock)]
      : []),
    ...(target.prerequisites ?? []).map((p) =>
      step('build prerequisite', p.argv, p.dir, p.source, {
        reason: p.reason,
        whenMissing: p.outputs.slice(0, 8).map(text),
        ...(p.outputs.length > 8 && { additionalOutputs: p.outputs.length - 8 }),
        ...(p.path && {
          importPath: p.path.map((l) => ({ file: text(l.file), package: text(l.package) })),
          ...(p.additionalLinks && { additionalLinks: p.additionalLinks }),
        }),
        ...(p.evidence && { importedFrom: text(p.evidence) }),
      }),
    ),
    ...(target.build ?? []).map((a) => step('build', a, dir)),
    ...(target.run?.length ? [step('run', target.run, dir)] : []),
  ];
  const result = {
    status: target.blocked ? 'blocked' : 'planned',
    target: text(target.kind),
    entry: text(target.entry),
    directory: text(dir),
    surface: target.view,
    adapter: target.adapter,
  };
  const links = connectionsOf(target).map((s) => ({
    entry: text(s.entry),
    name: text(s.service),
    ...(s.listener && {
      listener: { source: text(s.listener.source), line: s.listener.line, port: s.internalPort },
    }),
    clientEvidence: [
      ...new Set(s.routes.flatMap((r) => [r.source, ...(r.definitions ?? [])]).map(text)),
    ].slice(0, 6),
  }));
  if (links.length === 1) result.relatedService = links[0];
  else if (links.length) result.relatedServices = links;
  if (target.startupEvidence)
    result.startupSources = target.startupEvidence
      .slice(0, 6)
      .map((r) => ({ script: text(r.script), source: text(r.source), entry: text(r.entry) }));
  if (target.blocked) result.reason = text(target.blocked);
  if (target.runtime)
    result.runtime = {
      tool: text(target.runtime.tool),
      version: target.runtime.value ?? null,
      policy: target.runtime.policy,
    };
  result.requirements = (target.requirements ?? []).slice(0, 24).map((r) => ({
    tool: text(r.tool ?? target.runtime?.tool ?? 'Runtime'),
    value: text(r.value),
    source: text(r.file),
  }));
  result.steps = steps.slice(0, 32);
  if (steps.length > 32) result.additionalSteps = steps.length - 32;
  if (target.packageGraph) {
    const g = target.packageGraph;
    result.packages = {
      localPackages: g.localPackages,
      lockedPackages: g.lockedPackages,
      coverage: g.coverage,
      authoredPreparation: g.authoredPreparation,
      script: text(g.script),
      lock: g.lock && text(g.lock),
      installDir: text(installDir || '.'),
      ...(g.delegated && {
        delegated: {
          directory: text(g.delegated.directory ?? g.delegated.dir ?? '.'),
          script: text(g.delegated.script),
        },
      }),
    };
  }
  const conflict = target.conflict ?? target.runtime?.engineConflict;
  if (conflict)
    result.versionConflict = conflict
      .slice(0, 16)
      .map((c) => ({ source: text(c.file), value: text(c.value) }));
  if (target.composition) {
    if (target.composeFiles?.length > 1)
      result.configuration = {
        files: target.composeFiles.slice(0, 12).map(text),
        ...(target.composeFiles.length > 12 && { additionalFiles: target.composeFiles.length - 12 }),
      };
    const levels = new Map();
    result.services = target.composition.services.map((s) => {
      const deps = s.dependencies ?? [],
        level = 1 + Math.max(0, ...deps.map((d) => levels.get(d) ?? 0));
      levels.set(s.name, level);
      return {
        name: text(s.name),
        dependsOn: deps.map(text),
        ...(target.composition.networks?.length > 1 && {
          networks: s.networks.map((n) => text(n.name)),
        }),
        ...(target.composeFiles?.length > 1 &&
          s.source && { declaredIn: text(s.source.file), line: s.source.line }),
        stage: level,
        waitFor: deps.map((d) => ({
          service: text(d),
          condition: s.conditions?.[d] ?? 'service_started',
        })),
      };
    });
  }
  if (target.adapter === 'oci' && snapshot) result.capacity = sandboxCapacity(snapshot, target);
  if (observed)
    result.observed = {
      phase: text(observed.status ?? observed.phase),
      ...(observed.browserSurface && {
        execution: observed.browserSurface.kind === 'build' ? 'saved browser build' : 'browser source',
        entry: text(observed.browserSurface.entry),
        serverProcesses: 'offline',
      }),
      ...(observed.resolved?.version && { version: text(observed.resolved.version) }),
      ...(observed.resolved?.entryStatus && { httpStatus: observed.resolved.entryStatus }),
    };
  if (forChat) {
    // A launch with many packages must still leave room for the final run command
    // inside the protected observation budget. Omission counts are explicit.
    const size = () => Buffer.byteLength(JSON.stringify(result, null, 2));
    for (const [key, counter, min] of [
      ['steps', 'additionalSteps', 2],
      ['requirements', 'additionalRequirements', 1],
      ['services', 'additionalServices', 1],
      ['relatedServices', 'additionalRelatedServices', 1],
      ['versionConflict', 'additionalConflicts', 1],
    ]) {
      const rows = result[key];
      while (rows?.length > min && size() > 11500) {
        rows.splice(key === 'steps' ? rows.length - 2 : rows.length - 1, 1);
        result[counter] = (result[counter] ?? 0) + 1;
      }
    }
  }
  return result;
}
