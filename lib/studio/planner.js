import { imageRecipeIndex } from './image-source.js';
import { goListener } from './http-listeners.js';
import {
  cEntry,
  nativeBuild,
  rustPrograms,
  rustToolchain,
  programTokens,
} from './compiled-projects.js';
import { sqlDialect, sqlNames, sqlFile, useSqlEngine } from './sql-source.js';
import { scriptProjects } from './script-projects.js';
import path from 'node:path';
import { open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parse as parseToml } from 'smol-toml';
import { discoverSites, browserBuild, supportingFolder } from './site-entries.js';
import { buildEntries } from './build-entries.js';
import { connectServices } from './service-discovery.js';
import { openingProjects } from './opening-projects.js';
import { planNode } from './plan-node.js';
import { packageIndex } from '../reasoning/package-launch.js';
import { planPython } from './plan-python.js';
import { pythonInventory } from './python-inventory.js';
import { composeSurfaces, expandComposeSurfaces, imageFrontendOwners } from './compose-surfaces.js';
import { planComposition } from './compose.js';
import { composeNames, loadCompose, markIncludedProjects, composeDocuments } from './compose-model.js';
import { inspectScene } from './game.js';
import { jvmPlan } from './jvm.js';

const posix = path.posix;
const id = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const join = (dir, name) => (dir ? dir + '/' + name : name);
const nativeSource = /\.(?:c|cc|cpp|cxx)$/i;
const integerPort = (v) => Number.isInteger(v) && v > 0 && v < 65536;
const argv = (v) =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.length <= 64 &&
  v.every((x) => typeof x === 'string' && x.length <= 2048 && !x.includes('\0'));
export async function planProject(snapshot, { historicalReceipt } = {}) {
  const names = [...snapshot.files.keys()],
    targets = [];
  const contents = new Map();
  let cachedBytes = 0;
  const prefix = async (name) => {
    const f = await open(path.join(snapshot.root, name), 'r');
    try {
      const b = Buffer.alloc(Math.min(snapshot.files.get(name).size, 65536));
      const { bytesRead } = await f.read(b, 0, b.length, 0);
      return b.toString('utf8', 0, bytesRead);
    } finally {
      await f.close();
    }
  };
  const read = async (name) => {
    if (!snapshot.files.has(name)) return '';
    if (snapshot.files.get(name).size > 2 * 1024 * 1024)
      throw Object.assign(new Error('Launch declaration exceeds the 2 MiB inspection limit: ' + name), {
        code: 'LAUNCH_DECLARATION_LIMIT',
        file: name,
      });
    if (!contents.has(name)) {
      const size = snapshot.files.get(name).size;
      while (contents.size && (contents.size >= 1024 || cachedBytes + size > 16 * 1024 * 1024)) {
        const oldest = contents.keys().next().value;
        cachedBytes -= snapshot.files.get(oldest).size;
        contents.delete(oldest);
      }
      contents.set(name, await readFile(path.join(snapshot.root, name), 'utf8'));
      cachedBytes += size;
    }
    return contents.get(name);
  };
  function target(dir, entry, kind, settings = {}) {
    const t = {
      id: id(join(dir, entry) + '|' + kind),
      dir,
      entry: join(dir, entry),
      title: dir ? posix.basename(dir) : snapshot.name,
      kind,
      adapter: 'source',
      view: 'source',
      requirements: [],
      install: [],
      build: [],
      probe: [],
      notes: [],
      ...settings,
    };
    targets.push(t);
    return t;
  }
  const packages = packageIndex(snapshot, read);
  const cachedCompose = composeDocuments();
  const imageFacts = imageRecipeIndex(snapshot, read);
  const directories = new Map();
  for (const name of names) {
    const parent = posix.dirname(name),
      dir = parent === '.' ? '' : parent;
    if (!directories.has(dir)) directories.set(dir, []);
    directories.get(dir).push(posix.basename(name));
  }
  const python = await pythonInventory(snapshot, read);
  const pythonProjects = new Map();
  for (const dir of directories.keys()) {
    const entries = python.entries(dir);
    const manifest = python.environment(dir);
    if (!entries.length && !manifest) continue;
    const owner = manifest?.dir ?? dir;
    if (!pythonProjects.has(owner)) pythonProjects.set(owner, []);
    pythonProjects.get(owner).push(...entries);
  }
  async function inspectDirectory(dir, local) {
    const has = (n) => local.includes(n),
      text = (n) => read(join(dir, n));
    const chain = [dir];
    while (chain.at(-1)) {
      const up = posix.dirname(chain.at(-1));
      chain.push(up === '.' ? '' : up);
    }
    const nearest = (n) => chain.map((base) => join(base, n)).find((file) => snapshot.files.has(file));
    const sub = (n, e) => target(dir, n, e);
    const add = (n, e, opts) => target(dir, n, e, opts);
    const oci = (image, run, view = 'console', extras = {}) => ({
      adapter: 'oci',
      view,
      image,
      run,
      ...extras,
    });
    await scriptProjects({ dir, local, text, read, nearest, add, oci, snapshot, join });
    const composition = composeNames.find(has);
    if (composition) {
      const t = sub(composition, 'Compose application');
      try {
        const model = await loadCompose(t.entry, snapshot.files, read, cachedCompose);
        t.composeFiles = model.files;
        const c = planComposition(model.definition, dir, snapshot.files, model.origins);
        for (const service of c.services) {
          const facts = await imageFacts(service);
          if (facts.blocked)
            throw Object.assign(Error(facts.blocked), {
              composeDiagnostic: service.fieldSources?.build ?? { file: service.dockerfile },
            });
          if (facts.missingTarget)
            throw Object.assign(
              Error('No build stage named ' + service.buildTarget + ' in ' + service.dockerfile + '.'),
              { composeDiagnostic: service.fieldSources?.build ?? { file: service.dockerfile } },
            );
          if (facts.surface) service.imageSurface = facts.surface;
        }
        if (!c.port) {
          const declared = c.services.find((s) => s.imageSurface);
          if (declared) {
            c.primary = declared.name;
            c.port = declared.imageSurface.port;
          }
        }
        Object.assign(t, {
          adapter: 'image-project',
          composition: c,
          view: c.port ? 'web' : 'console',
          port: c.port,
          requirements: c.services.map((s) => ({
            tool: s.name,
            file: s.dockerfile ?? s.fieldSources?.image?.file ?? s.source?.file ?? t.entry,
            value: s.image ?? 'Build from Dockerfile',
          })),
        });
      } catch (e) {
        t.blocked = e.message;
        if (e.composeFiles) t.composeFiles = e.composeFiles;
        if (t.composeFiles)
          t.missingComposeFiles = t.composeFiles.filter((f) => !snapshot.files.has(f));
        t.launchDiagnostic = e.composeDiagnostic ?? { file: t.entry };
      }
    }
    if (has('Dockerfile')) {
      const file = join(dir, 'Dockerfile');
      const facts = await imageFacts({ dockerfile: file, context: dir }, true);
      const httpListeners = facts.ports;
      const ports = httpListeners.map((p) => p.port);
      add('Dockerfile', 'Container image', {
        ...(facts.blocked && { blocked: facts.blocked, launchDiagnostic: { file } }),
        httpListeners,
        adapter: 'image-project',
        view: ports.length ? 'web' : 'console',
        port: ports[0],
        composition: {
          primary: 'app',
          port: ports[0],
          serviceNames: ['app'],
          services: [
            {
              name: 'app',
              context: dir,
              dockerfile: file,
              ...(facts.surface && { imageSurface: facts.surface }),
              env: {},
              args: {},
              mounts: [],
              dependencies: [],
              conditions: {},
              ports,
              expose: [],
            },
          ],
        },
        requirements: facts.bases.map(({ value, line }) => ({
          tool: 'Base image',
          value,
          line,
          file: 'Dockerfile',
        })),
      });
    }
    if (has('tracecode.project.json')) {
      const t = sub('tracecode.project.json', 'Custom runtime');
      try {
        const m = JSON.parse(await text('tracecode.project.json'));
        if (
          m.version !== 1 ||
          !/^([a-z0-9][a-z0-9._/:~-]*)(:[a-zA-Z0-9._-]+|@sha256:[a-f0-9]{64})$/.test(m.image) ||
          !argv(m.run) ||
          !['web', 'console', 'game'].includes(m.view ?? 'console') ||
          ((m.view === 'web' || m.view === 'game') && !integerPort(m.port))
        )
          throw new Error('Use a versioned OCI image, a run argument array and a valid view/port.');
        for (const field of ['install', 'build'])
          if (m[field] && (!Array.isArray(m[field]) || m[field].length > 12 || !m[field].every(argv)))
            throw new Error('Invalid ' + field + ' command list.');
        Object.assign(
          t,
          oci(m.image, m.run, m.view ?? 'console', {
            title: typeof m.name === 'string' ? m.name.slice(0, 100) : t.title,
            port: m.port,
            ...(m.view === 'web' &&
              integerPort(m.port) && {
                httpListeners: [{ port: m.port, source: t.entry, kind: 'Project launch declaration' }],
              }),
            install: m.install ?? [],
            build: m.build ?? [],
            nodeProbe: m.instrumentation === 'node',
            requirements: [{ tool: 'OCI image', value: m.image, file: t.entry }],
          }),
        );
      } catch (e) {
        t.blocked = e.message;
      }
    }
    if (has('package.json'))
      await planNode({ dir, text, read, packages, snapshot, nearest, sub, oci, join });
    const cmake = has('CMakeLists.txt'),
      cpp = local.filter((n) => nativeSource.test(n));
    if (cmake || cpp.length) {
      const script = cmake ? await text('CMakeLists.txt') : '';
      const sources = await Promise.all(
        cpp.map((n) =>
          cmake || snapshot.files.get(join(dir, n)).size > 2 * 1024 * 1024
            ? prefix(join(dir, n))
            : text(n),
        ),
      );
      const game = /SDL[23]?|SFML|X11\/Xlib|glfw|raylib/i.test(script + '\n' + sources.join('\n'));
      const mains = cpp.filter((n, i) => cEntry(sources[i] ?? ''));
      const entries = cmake ? ['CMakeLists.txt'] : mains;
      for (const e of entries) {
        const t = add(
          e,
          game ? 'Native game' : cmake ? 'CMake application' : 'Native application',
          oci(
            game ? 'tracecode/native-display:1' : 'tracecode/native:1',
            cmake ? [] : ['/tmp/tc-application'],
            game ? 'native-game' : 'console',
            {
              nativeKit: game ? 'display' : 'base',
              probe: ['g++', '--version'],
              cmake,
              build: cmake
                ? [
                    ['cmake', '-S', '.', '-B', '/tmp/tc-build', '-G', 'Ninja'],
                    ['cmake', '--build', '/tmp/tc-build', '--parallel', '2'],
                  ]
                : nativeBuild(cpp, e, mains, [
                    ...(game && sources.some((v) => v.includes('X11/Xlib')) ? ['-lX11'] : []),
                    ...(game && sources.some((v) => v.includes('SDL')) ? ['-lSDL2'] : []),
                  ]),
              programFile: cmake ? undefined : join(dir, e),
              requirements: [
                {
                  tool: cmake ? 'CMake' : 'Compiler',
                  value: cmake
                    ? (/cmake_minimum_required\s*\(\s*VERSION\s+([^ )]+)/i.exec(script)?.[1] ??
                      'project configuration')
                    : e.endsWith('.c')
                      ? 'C'
                      : 'C++',
                  file: e,
                },
              ],
            },
          ),
        );
        if (cmake) t.notes.push('The built CMake codemodel determines the executable artifact.');
      }
    }
    const pythonEntries = pythonProjects.get(dir);
    if (pythonEntries) {
      for (const entryInfo of pythonEntries.length ? pythonEntries : [null])
        await planPython({
          dir,
          has,
          text,
          read,
          nearest,
          sub,
          oci,
          join,
          entryInfo,
          python,
          many: pythonEntries.length > 1,
        });
    }
    if (has('Cargo.toml')) {
      const t = sub('Cargo.toml', 'Rust');
      try {
        const c = parseToml(await text('Cargo.toml'));
        const programs = rustPrograms(c, dir, snapshot.files);
        if (!programs.length) {
          t.kind = c.package ? 'Rust library' : 'Cargo workspace';
          t.notes.push('The manifest declares no executable in this folder.');
        } else {
          const pin = await rustToolchain(nearest, read, c.package['rust-version']),
            locked = nearest('Cargo.lock') ? ['--locked'] : [];
          for (const [i, program] of programs.entries()) {
            const app = i === 0 ? t : sub(program.file, 'Rust');
            Object.assign(
              app,
              oci(
                pin.version === 'stable' ? 'rust:bookworm' : 'rust:' + pin.version + '-bookworm',
                ['/tmp/tc-build/cargo/debug/' + program.name],
                'console',
                {
                  programFile: join(dir, program.file),
                  title: program.name,
                  defaultProgram: program.preferred,
                  install: [['cargo', 'fetch', ...locked]],
                  build: [
                    [
                      'cargo',
                      'build',
                      '--offline',
                      ...locked,
                      '--target-dir',
                      '/tmp/tc-build/cargo',
                      '--bin',
                      program.name,
                    ],
                  ],
                  probe: ['rustc', '--version'],
                  requirements: [
                    { tool: 'Rust', value: pin.version, file: pin.manifest || join(dir, 'Cargo.toml') },
                  ],
                },
              ),
            );
          }
        }
      } catch (e) {
        t.blocked = e.message;
      }
    }
    if (has('go.mod')) {
      const mod = await text('go.mod'),
        version =
          /^toolchain\s+go(\d+\.\d+(?:\.\d+)?)/m.exec(mod)?.[1] ??
          /^go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(mod)?.[1] ??
          '1.23';
      const modules = [
        dir,
        ...[...directories.keys()].filter(
          (d) => d.startsWith(join(dir, 'cmd/')) && !d.slice(join(dir, 'cmd/').length).includes('/'),
        ),
      ];
      let found = false;
      for (const location of modules) {
        const goFiles = (directories.get(location) ?? []).filter(
          (n) => n.endsWith('.go') && !n.endsWith('_test.go'),
        );
        const goSources = await Promise.all(goFiles.slice(0, 30).map((f) => prefix(join(location, f))));
        const code = goSources.join('\n');
        const httpListeners = goSources
          .map((source, i) => goListener(source, join(location, goFiles[i])))
          .filter(Boolean);
        if (!/package\s+main\b/.test(code)) continue;
        found = true;
        const relative = posix.relative(dir || '.', location || '.'),
          entry = relative ? relative + '/' + goFiles[0] : 'go.mod';
        add(
          entry,
          'Go',
          oci(
            'golang:' + version + '-bookworm',
            ['/tmp/tc-application'],
            code.includes('ListenAndServe') ? 'web' : 'console',
            {
              title: relative ? posix.basename(location) : posix.basename(dir) || snapshot.name,
              ...(httpListeners.length === 1 && { httpListeners }),
              port:
                httpListeners[0]?.port ??
                (Number(/ListenAndServe\(\s*"[^"]*:(\d+)"/.exec(code)?.[1]) || 8080),
              install: [['go', 'mod', 'download']],
              build: [['go', 'build', '-o', '/tmp/tc-application', relative ? './' + relative : '.']],
              probe: ['go', 'version'],
              requirements: [{ tool: 'Go', value: version, file: join(dir, 'go.mod') }],
            },
          ),
        );
      }
      if (!found)
        add('go.mod', 'Go module', {
          blocked:
            'This module has no root or cmd main package. Select an executable in a launch recipe.',
        });
    }
    for (const cs of local.filter((n) => n.endsWith('.csproj'))) {
      const xml = await text(cs),
        globalFile = nearest('global.json');
      let global;
      try {
        global = globalFile ? JSON.parse(await read(globalFile)) : {};
      } catch {
        add(cs, '.NET', { blocked: 'Invalid SDK selection in ' + globalFile });
        continue;
      }
      const version = global.sdk?.version ?? /TargetFramework>net(\d+\.\d+)/.exec(xml)?.[1];
      const t = sub(cs, '.NET');
      const outputType = /<OutputType\s*>([^<]+)<\/OutputType\s*>/i.exec(xml)?.[1]?.trim();
      if (
        /^library$/i.test(outputType ?? '') ||
        (!outputType &&
          /<Project\s+Sdk=["']Microsoft\.NET\.Sdk["']/i.test(xml) &&
          !/<Import\b/i.test(xml) &&
          !nearest('Directory.Build.props') &&
          !nearest('Directory.Build.targets'))
      ) {
        t.kind = '.NET library';
        t.role = 'library';
        t.notes.push(
          'This SDK project declares a library. Its consuming application supplies the executable.',
        );
      } else if (!version || !/^\d+\.\d+(\.\d+)?$/.test(version))
        t.blocked = 'Choose the SDK for this target framework in global.json.';
      else
        Object.assign(
          t,
          oci(
            'mcr.microsoft.com/dotnet/sdk:' + version,
            ['dotnet', 'run', '--no-build', '--project', cs],
            xml.includes('Sdk.Web') ? 'web' : 'console',
            {
              port: 8080,
              install: [['dotnet', 'restore', cs]],
              build: [['dotnet', 'build', '--no-restore', cs]],
              probe: ['dotnet', '--version'],
              requirements: [
                { tool: '.NET SDK', value: version, file: global.sdk ? 'global.json' : cs },
              ],
            },
          ),
        );
    }
    const jvm = ['pom.xml', 'build.gradle.kts', 'build.gradle'].find(has);
    if (jvm) {
      const t = sub(jvm, jvm === 'pom.xml' ? 'Maven application' : 'Gradle application');
      try {
        const prefix = join(dir, 'src/main/java/');
        Object.assign(
          t,
          await jvmPlan({
            maven: jvm === 'pom.xml',
            manifest: jvm,
            read: text,
            has,
            dir,
            mainFiles: names
              .filter((n) => n.startsWith(prefix) && n.endsWith('.java'))
              .map((n) => posix.relative(dir || '.', n)),
          }),
        );
      } catch (e) {
        t.blocked = e.message;
      }
    }
    for (const java of local.filter(
      (n) =>
        n.endsWith('.java') &&
        !chain.some((ancestor) =>
          ['pom.xml', 'build.gradle', 'build.gradle.kts'].some((f) =>
            snapshot.files.has(join(ancestor, f)),
          ),
        ),
    )) {
      const javaText = programTokens(await text(java));
      if (!/static\s+void\s+main\s*\(/.test(javaText)) continue;
      const javaPin = nearest('.java-version');
      const pin = javaPin ? (await read(javaPin)).trim() : '21';
      const javaFiles = local.filter((n) => n.endsWith('.java')),
        pkg = /\bpackage\s+([\w.]+)\s*;/.exec(javaText)?.[1];
      const cls = (pkg ? pkg + '.' : '') + posix.basename(java, '.java');
      const t = add(
        java,
        'Java application',
        oci('eclipse-temurin:' + pin + '-jdk', ['java', '-cp', '/tmp/tc-build', cls], 'console', {
          programFile: join(dir, java),
          build: [
            ['mkdir', '-p', '/tmp/tc-build'],
            ['javac', '-d', '/tmp/tc-build', ...javaFiles],
          ],
          probe: ['java', '--version'],
          requirements: [{ tool: 'JDK', value: pin, file: javaPin || join(dir, java) }],
        }),
      );
      if (!/^\d{1,2}$/.test(pin)) t.blocked = 'The Java adapter needs an explicit JDK major version.';
    }
    if (!nearest('Cargo.toml'))
      for (const file of local.filter((n) => n.endsWith('.rs'))) {
        const code = programTokens(await text(file));
        if (!/\bfn\s+main\s*\(/.test(code)) continue;
        const t = sub(file, 'Rust program');
        try {
          const pin = await rustToolchain(nearest, read);
          Object.assign(
            t,
            oci(
              pin.version === 'stable' ? 'rust:bookworm' : 'rust:' + pin.version + '-bookworm',
              ['/tmp/tc-application'],
              'console',
              {
                programFile: join(dir, file),
                build: [['rustc', file, '--edition', '2021', '-o', '/tmp/tc-application']],
                probe: ['rustc', '--version'],
                requirements: [
                  { tool: 'Rust', value: pin.version, file: pin.manifest || join(dir, file) },
                ],
              },
            ),
          );
        } catch (e) {
          t.blocked = e.message;
        }
      }
    if (!nearest('go.mod')) {
      const files = local.filter((n) => n.endsWith('.go') && !n.endsWith('_test.go')),
        sources = await Promise.all(files.map(text));
      const i = sources.findIndex(
        (s) =>
          /\bpackage\s+main\b/.test(programTokens(s)) && /\bfunc\s+main\s*\(/.test(programTokens(s)),
      );
      if (i >= 0) {
        const versionFile = nearest('.go-version'),
          version = versionFile ? (await read(versionFile)).trim() : '1.23.0',
          t = sub(files[i], 'Go program');
        const httpListeners = sources
          .map((source, i) => goListener(source, join(dir, files[i])))
          .filter(Boolean);
        if (!/^\d+\.\d+(?:\.\d+)?$/.test(version))
          t.blocked = 'Declare a numeric Go toolchain version.';
        else
          Object.assign(
            t,
            oci(
              'golang:' + version + '-bookworm',
              ['/tmp/tc-application'],
              sources.some((s) => s.includes('ListenAndServe')) ? 'web' : 'console',
              {
                ...(httpListeners.length === 1 && { httpListeners }),
                port:
                  httpListeners[0]?.port ??
                  (Number(/ListenAndServe\(\s*"[^"]*:(\d+)"/.exec(sources.join('\n'))?.[1]) || 8080),
                programFile: join(dir, files[i]),
                build: [['go', 'build', '-o', '/tmp/tc-application', ...files]],
                probe: ['go', 'version'],
                requirements: [
                  { tool: 'Go', value: version, file: versionFile || join(dir, files[i]) },
                ],
              },
            ),
          );
      }
    }
    if (has('project.godot')) {
      const cfg = await text('project.godot');
      const version = /config\/features\s*=\s*PackedStringArray\(\s*"(4\.\d+(?:\.\d+)?)/.exec(cfg)?.[1];
      const t = sub('project.godot', 'Godot game');
      if (!version) t.blocked = 'No supported Godot 4 version was found in project.godot.';
      else if (/"C#"/.test(cfg))
        t.blocked =
          'This Godot project needs the .NET editor and its matching export dependencies. Provide a compatible launch image.';
      else
        Object.assign(
          t,
          oci(
            'Godot ' + version,
            [
              'godot',
              '--path',
              '.',
              '--rendering-method',
              'gl_compatibility',
              '--audio-driver',
              'Dummy',
              '--resolution',
              '960x540',
              '--position',
              '0,0',
            ],
            'native-game',
            {
              godotVersion: version,
              scene: await inspectScene(snapshot, dir, cfg),
              build: [['godot', '--headless', '--editor', '--import', '--path', '.']],
              requirements: [{ tool: 'Godot compatibility', value: version, file: 'project.godot' }],
              probe: ['godot', '--version'],
            },
          ),
        );
    }
    const otherBuild = [
      'Package.swift',
      'pubspec.yaml',
      'build.zig',
      'mix.exs',
      'stack.yaml',
      'meson.build',
      'dune-project',
      'cabal.project',
      'project.pbxproj',
    ].find(has);
    if (
      otherBuild &&
      !targets.some((t) => t.dir === dir && t.adapter !== 'source' && t.view !== 'database')
    )
      add(otherBuild, 'Application build definition', {
        blocked:
          'This project declares its build in ' +
          otherBuild +
          '. Supply its Linux toolchain and entry command in a Dockerfile or tracecode.project.json to run it here.',
      });
    const sqls = local.filter((n) => sqlFile.test(n));
    if (sqls.length) {
      const scripts = sqls.toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true }));
      const files = scripts.map((n) => join(dir, n));
      const samples = await Promise.all(files.slice(0, 64).map(prefix)),
        dialect = sqlDialect(files, samples);
      const t = add(scripts[0], dialect === 'sqlite' ? 'SQL schema' : sqlNames[dialect] + ' schema', {
        view: 'database',
        scripts: files,
        requirements: [
          {
            tool: dialect,
            value:
              dialect === 'sqlite'
                ? 'embedded SQLite'
                : dialect === 'postgres'
                  ? 'embedded PostgreSQL'
                  : dialect === 'mysql'
                    ? '8.4'
                    : dialect === 'duckdb'
                      ? '1.4.5'
                      : 'Declared SQL',
            file: files[0],
          },
        ],
      });
      Object.assign(t, useSqlEngine(t, dialect));
    }
    for (const db of local.filter((n) => snapshot.files.get(join(dir, n))?.duckdb)) {
      const file = join(dir, db),
        t = add(db, 'DuckDB database', {
          view: 'database',
          database: file,
          requirements: [{ tool: 'DuckDB', value: '1.4.5', file }],
        });
      Object.assign(t, useSqlEngine(t, 'duckdb'));
      if (snapshot.files.has(file + '.wal'))
        t.blocked = 'This database has an active write-ahead log. Open a checkpointed DuckDB copy.';
    }
    for (const db of local.filter((n) => snapshot.files.get(join(dir, n))?.sqlite))
      add(db, 'SQLite database', {
        adapter: 'database',
        view: 'database',
        dialect: 'sqlite',
        database: join(dir, db),
        requirements: [{ tool: 'SQLite', value: 'verified database header', file: db }],
      });
    for (const file of local.filter(
      (n) => /\.(?:uproject|sln)$/.test(n) || n === 'ProjectVersion.txt',
    )) {
      if (file === 'ProjectVersion.txt' && !dir.endsWith('ProjectSettings')) continue;
      add(
        file,
        file === 'ProjectVersion.txt'
          ? 'Unity project'
          : file.endsWith('.uproject')
            ? 'Unreal project'
            : 'Build definition',
        {
          blocked:
            'This build requires its project-specific toolchain or entry point. A tracecode.project.json recipe can supply an OCI image and commands.',
        },
      );
    }
  }
  for (const [dir, local] of directories) {
    try {
      await inspectDirectory(dir, local);
    } catch (error) {
      if (error.code !== 'LAUNCH_DECLARATION_LIMIT') throw error;
      const name = error.file,
        entry = posix.relative(dir || '.', name);
      if (!targets.some((t) => t.entry === name && t.blocked))
        target(dir, entry, 'Project declaration', { blocked: error.message });
    }
  }
  const pages = await discoverSites({ snapshot, targets, target, read, prefix });
  for (const app of targets) {
    const build = await browserBuild(snapshot, app, pages, targets, read, historicalReceipt);
    if (build) app.browserBuild = build;
  }
  await buildEntries(targets, read, snapshot.files);
  markIncludedProjects(targets);
  const owners = imageFrontendOwners(targets);
  const views = composeSurfaces(targets, owners);
  await connectServices(snapshot, targets, read, pages, owners);
  expandComposeSurfaces(targets, views);
  if (!targets.some((t) => t.adapter !== 'source' || t.blocked)) {
    const styles = names.filter(
      (n) => n.endsWith('.css') && !supportingFolder(posix.dirname(n) === '.' ? '' : posix.dirname(n)),
    );
    if (styles.length)
      target('', styles[0], 'Stylesheets', {
        adapter: 'stylesheet',
        view: 'styles',
        styleFiles: styles,
      });
  }
  if (!targets.length && names.length)
    target('', names[0], 'Source collection', {
      notes: ['No application entry point was declared. Browse the source or add a launch recipe.'],
    });
  targets.sort(
    (a, b) =>
      Number(a.view === 'database') - Number(b.view === 'database') ||
      targetRank(b) - targetRank(a) ||
      a.entry.localeCompare(b.entry),
  );
  return targets;
}

// A supporting database can never win an application launch simply because it is nearer the folder root.
export function targetRank(t) {
  const location = t.sourceDir ?? t.dir;
  const support =
    /(?:^|\/)(?:tests?|examples?|docs?|helper_files|fixtures|backups?|tools|scripts)(?:\/|$)/i.test(
      location,
    );
  const depth = location ? location.split('/').length : 0;
  const family =
    t.kind === 'Custom runtime'
      ? 95
      : t.kind === 'Compose application'
        ? 90
        : t.kind === 'Container image'
          ? 83
          : t.adapter === 'static'
            ? 60
            : t.view === 'database'
              ? 15
              : t.adapter === 'source'
                ? 31
                : 75;
  return (
    family +
    (t.defaultProgram ? 3 : 0) -
    (support ? 28 : 0) +
    (location ? 0 : 14) -
    Math.min(depth, 10) +
    (t.framework ? 2 : 0) -
    (t.blocked ? 1000 : 0)
  );
}
export function projectChoices(targets) {
  return openingProjects(targets, targetRank);
}
export function preferredTargets(targets) {
  return projectChoices(targets).filter((t) => !t.blocked && t.adapter !== 'source');
}

export function automaticChoice(candidates, projectName, getName = (t) => t.programFile ?? t.entry) {
  const normalized = (x) =>
    String(x ?? '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '');
  const project = normalized(projectName);
  function score(item) {
    const name = getName(item).replaceAll('\\', '/'),
      parts = name.split('/'),
      base = parts.pop().replace(/\.[^.]+$/, '');
    return (
      Number(!!project && [base, ...parts].some((p) => normalized(p) === project)) * 8 +
      Number(/^(?:app|main|index|server|web|client)$/i.test(base)) * 3 -
      Number(
        /(?:^|[\W_])(?:test(?:s)?|bench(?:marks?)?|examples?|demo|helper|fixtures?)(?:$|[\W_])/i.test(
          name,
        ),
      ) *
        12
    );
  }
  return candidates.toSorted(
    (a, b) =>
      score(b) - score(a) ||
      getName(a).localeCompare(getName(b), 'en') ||
      String(a.id ?? '').localeCompare(String(b.id ?? ''), 'en'),
  )[0];
}
