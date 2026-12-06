import { capturedNodeListener } from './http-listeners.js';
import { nodeEntry } from './node-entry.js';
import path from 'node:path';
import { resolveNode, withDependencyEngines } from './versions.js';
const posix = path.posix;
const packageName = /^(npm|pnpm|yarn)@(\d+\.\d+\.\d+)(?:\+sha\d+\.[A-Za-z0-9+/=.-]+)?$/;
export async function planNode({ dir, text, read, packages, snapshot, nearest, sub, oci, join }) {
  const t = sub('package.json', 'JavaScript / TypeScript');
  try {
    const m = (await packages.manifest(dir)) ?? JSON.parse(await text('package.json'));
    const installDir = await packages.owner(dir),
      owner = installDir === dir ? m : await packages.manifest(installDir);
    const pins = [];
    for (const n of ['.nvmrc', '.node-version', '.tool-versions']) {
      const file = nearest(n);
      if (!file) continue;
      const raw = (await read(file)).trim(),
        value = n === '.tool-versions' ? /^nodejs\s+(\S+)/m.exec(raw)?.[1] : raw.split(/\s+#/)[0];
      if (value) pins.push({ file, value });
    }
    for (const [file, value] of [
      [join(dir, 'package.json') + '#volta.node', m.volta?.node],
      ...(m !== owner
        ? [
            [join(installDir, 'package.json') + '#engines.node', owner.engines?.node],
            [join(installDir, 'package.json') + '#volta.node', owner.volta?.node],
          ]
        : []),
    ])
      if (value) pins.push({ file, value });
    let runtime = resolveNode(pins, m.engines?.node, join(dir, 'package.json') + '#engines.node');
    const deps = { ...m.dependencies, ...m.devDependencies };
    const lockTypes = [
      ['npm', 'npm-shrinkwrap.json'],
      ['npm', 'package-lock.json'],
      ['pnpm', 'pnpm-lock.yaml'],
      ['yarn', 'yarn.lock'],
    ]
      .map(([k, n]) => [k, join(installDir, n)])
      .filter(([, n]) => snapshot.files.has(n));
    const declaration = m.packageManager ?? owner.packageManager,
      configured = declaration && packageName.exec(declaration);
    if (declaration && !configured)
      throw new Error('Unsupported packageManager declaration: ' + declaration);
    if (m.packageManager && owner.packageManager && m.packageManager !== owner.packageManager)
      throw new Error('The workspace and package declare different package managers.');
    const managers = new Set(lockTypes.map(([manager]) => manager));
    if (managers.size > 1 && !configured)
      throw new Error('Conflicting package-manager locks. Declare packageManager in package.json.');
    const manager = configured?.[1] ?? lockTypes[0]?.[0] ?? 'npm';
    if (managers.size && !managers.has(manager))
      throw new Error('The declared package manager disagrees with the lockfile.');
    const lock = lockTypes.find(([p]) => p === manager)?.[1];
    const scripts = m.scripts ?? {};
    const command = ['dev', 'start', 'serve', 'preview'].find(
      (k) => typeof scripts[k] === 'string' && scripts[k].trim(),
    );
    const script = scripts[command] ?? '';
    const invocation = /^\s*(?:node|tsx|ts-node)\s+([^;&|]+)/.exec(script)?.[1];
    const tokens = invocation?.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
    const scriptFile = tokens.some((v) => ['-e', '--eval', '-p', '--print'].includes(v))
      ? undefined
      : tokens
          .map((v) => v.replace(/^(['"])(.*)\1$/, '$2'))
          .find((v) => !v.startsWith('-') && /\.[cm]?[jt]sx?$/i.test(v));
    const bins =
      typeof m.bin === 'string'
        ? [m.bin]
        : Object.values(m.bin ?? {}).filter((n) => typeof n === 'string');
    const bin = [...new Set(bins.map((n) => n.replace(/^\.\//, '')))].filter((n) =>
      snapshot.files.has(join(dir, n)),
    );
    const main = [
      ...(bin.length === 1 ? [bin[0]] : []),
      scriptFile && posix.normalize(scriptFile),
      typeof m.main === 'string' ? m.main.replace(/^\.\//, '') : '',
      'server.ts',
      'server.js',
      'server.mjs',
      'index.ts',
      'index.js',
      'index.mjs',
      'src/index.ts',
    ].find((n) => n && snapshot.files.has(join(dir, n)));
    const framework = ['vite', 'next', 'astro', 'nuxt', '@angular/core', 'react-scripts'].find(
      (k) => k in deps,
    );
    const server = Boolean(
      framework ||
      ['express', 'fastify', 'koa', 'hono'].some((k) => k in deps) ||
      (main && /\b(?:createServer|listen)\s*\(/.test(await text(main))) ||
      /(?:vite|next|serve|server|astro|nuxt)/.test(scripts[command] ?? ''),
    );
    const ports = (s) =>
      Number(/(?:--port(?:=|\s+)|\bPORT=|\.listen\(\s*)(\d{2,5})\b/.exec(s)?.[1]) || undefined;
    let port =
      ports(scripts[command] ?? '') ||
      (main && ports(await text(main))) ||
      (framework === 'vite' ? 5173 : framework === 'astro' ? 4321 : 3000);
    const install = [];
    const managerVersion = configured?.[2];
    if (manager !== 'npm' || managerVersion) {
      if (!managerVersion && manager !== 'npm')
        throw new Error(
          'Pin ' + manager + ' in package.json#packageManager to reproduce this lockfile.',
        );
      const distribution =
        manager === 'yarn' && Number(managerVersion.split('.')[0]) >= 2 ? '@yarnpkg/cli-dist' : manager;
      install.push([
        'npm',
        'install',
        '--ignore-scripts',
        '--prefix',
        '/tmp/tc-tools',
        '--no-audit',
        '--no-fund',
        distribution + '@' + managerVersion,
      ]);
    }
    const tool = managerVersion ? '/tmp/tc-tools/node_modules/.bin/' + manager : manager;
    const viteDefault = !command && framework === 'vite' && snapshot.files.has(join(dir, 'index.html'));
    const startup = main ? nodeEntry(await text(main), main) : null;
    if (!command && !viteDefault && !(main && (bin.includes(main) || startup?.program))) {
      t.role = main ? 'library' : 'tooling';
      t.kind = main ? 'JavaScript library' : 'Project tooling';
      t.notes.push(
        main
          ? 'The package exports ' + main + ' for other modules to import.'
          : 'The package declares no application start command.',
      );
      return;
    }
    const inferred = await packages.analyze(dir, lock, command, tool);
    const compatible = inferred.compatible;
    const prepared = compatible?.primary;
    let portableListener = false;
    if (compatible) {
      t.portableScripts = compatible.records;
      t.notes.push('TraceCode can run the declared Windows startup in the isolated workspace.');
      t.startupEvidence = compatible.records.map((r) => ({
        script: r.key,
        source: r.source ?? r.manifest,
        entry: r.entry,
      }));
      if (prepared && snapshot.files.get(prepared.entry).size <= 256 * 1024) {
        const source = await read(prepared.entry);
        portableListener = nodeEntry(source, prepared.entry).listener;
        port = Number(prepared.env.PORT) || ports(source) || port;
      }
    }
    const usesDependencies = !!(Object.keys(deps).length || lock || inferred.delegatedNeedsInstall);
    const modernYarn = manager === 'yarn' && Number(managerVersion.split('.')[0]) >= 2;
    const yarnCache = [
      'YARN_ENABLE_GLOBAL_CACHE=false',
      'YARN_CACHE_FOLDER=/work/.tracecode/yarn-cache',
    ];
    let offlineInstall;
    if (usesDependencies) {
      if (manager === 'npm') {
        install.push([tool, lock ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund']);
        offlineInstall = [tool, 'rebuild', '--offline'];
      } else if (manager === 'pnpm') {
        install.push([
          tool,
          'install',
          '--ignore-scripts',
          '--ignore-pnpmfile',
          ...(lock ? ['--frozen-lockfile'] : []),
        ]);
        offlineInstall = [tool, 'rebuild', '--pending'];
      } else if (modernYarn) {
        install.push([
          'env',
          ...yarnCache,
          'YARN_ENABLE_SCRIPTS=false',
          tool,
          'install',
          ...(lock ? ['--immutable'] : []),
        ]);
        offlineInstall = [
          'env',
          ...yarnCache,
          'YARN_ENABLE_NETWORK=false',
          tool,
          'install',
          '--immutable',
        ];
      } else {
        install.push([
          tool,
          'install',
          '--ignore-scripts',
          '--non-interactive',
          ...(lock ? ['--frozen-lockfile'] : []),
        ]);
        offlineInstall = [
          tool,
          'install',
          '--offline',
          '--force',
          '--frozen-lockfile',
          '--non-interactive',
        ];
      }
    }
    if (inferred.constraints.length)
      runtime = withDependencyEngines(
        pins,
        m.engines?.node,
        join(dir, 'package.json') + '#engines.node',
        inferred.constraints,
      );
    t.notes.push(...inferred.notes);
    if (runtime.dependencyNote) t.notes.push(runtime.dependencyNote);
    t.prerequisites = inferred.builds;
    t.packageGraph = inferred.info;
    if (manager === 'npm') t.installManifests = await packages.installInputs(installDir, lock);
    if (inferred.port && !prepared?.env.PORT) port = inferred.port;
    const listenerFile =
      prepared?.entry ??
      (scriptFile && main === posix.normalize(scriptFile)
        ? join(dir, main)
        : !command && main
          ? join(dir, main)
          : null);
    const listener =
      listenerFile && snapshot.files.get(listenerFile)?.size <= 1024 * 1024 && !framework
        ? await capturedNodeListener(snapshot, read, listenerFile)
        : undefined;
    if (listener && !prepared?.env.PORT && !ports(script)) port = listener.port;
    const run = command
      ? [tool, 'run', command]
      : viteDefault
        ? [
            'node',
            '--input-type=module',
            '-e',
            'import {createServer} from "vite";const app=await createServer({server:{host:"127.0.0.1",port:' +
              port +
              ',strictPort:true}});await app.listen();',
          ]
        : ['node', main];
    if (framework === 'vite' && command && /^(?:vite)(?:\s|$)/.test(scripts[command].trim()))
      run.push(
        ...(manager === 'npm' ? ['--'] : []),
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--strictPort',
      );
    Object.assign(
      t,
      oci(
        runtime.value ? 'node:' + runtime.value + '-bookworm-slim' : null,
        run,
        listener ||
          server ||
          portableListener ||
          inferred.delegatedServer ||
          ['next', 'vite', 'astro', 'nuxt'].includes(inferred.program)
          ? 'web'
          : 'console',
        {
          title: m.name || t.title,
          ...(listener && port === listener.port && { httpListeners: [listener] }),
          runtime,
          nodeProbe: true,
          observePort:
            !!listener ||
            server ||
            portableListener ||
            inferred.delegatedServer ||
            ['next', 'vite', 'astro', 'nuxt'].includes(inferred.program),
          probe: ['node', '--version'],
          port,
          install,
          npmRebuild: manager === 'npm' && usesDependencies ? tool : undefined,
          offlineInstall,
          requirements: [
            ...runtime.requirements,
            { tool: manager, value: managerVersion ?? 'bundled', file: lock ?? 'package.json' },
          ],
          dependencies: Object.keys(deps).sort(),
          framework,
        },
      ),
    );
    t.installDir = installDir;
    if (!lock && Object.keys(deps).length)
      t.notes.push(
        'Dependency ranges are resolved at install time because this package supplies no lockfile.',
      );
  } catch (e) {
    t.blocked = e.message;
    if (e.conflict) t.conflict = e.conflict;
  }
}
